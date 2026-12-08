/**
 * Amazon Transcribe Streaming — pt-BR integration
 *
 * Receives WebM/Opus audio chunks from the bot via WebSocket,
 * converts to PCM, and streams to Amazon Transcribe (pt-BR) in real-time.
 *
 * Speaker diarization: up to 10 speakers per meeting.
 */

import { once } from "node:events";
import { spawn } from "node:child_process";
import {
  TranscribeStreamingClient,
  StartStreamTranscriptionCommand,
  type AudioStream,
  type Item,
  type TranscriptResultStream,
} from "@aws-sdk/client-transcribe-streaming";
import { storage } from "./storage.js";
import { generateSummary } from "./summarize.js";

const transcribeClient = new TranscribeStreamingClient({
  region: process.env.AWS_REGION || "us-east-1",
});

export interface TranscriptSegment {
  meetingId: string;
  speakerLabel: string;
  text: string;
  startTime: number;
  endTime: number;
  isPartial: boolean;
}

interface Piece {
  speaker: string;
  text: string;
  start: number;
  end: number;
}

/**
 * Divide um resultado do Transcribe em trechos por falante. Um único resultado pode conter
 * troca de falante, e cada item traz o seu `Speaker`; pontuação acompanha o falante atual.
 */
export function splitBySpeaker(
  items: Item[] | undefined,
  fallbackText: string,
  lastSpeaker: string,
  start: number,
  end: number
): Piece[] {
  const pieces: Piece[] = [];
  let cur: Piece | null = null;
  for (const it of items ?? []) {
    const content = it.Content ?? "";
    if (!content) continue;
    const punct = it.Type === "punctuation";
    const speaker: string = it.Speaker ?? cur?.speaker ?? lastSpeaker;
    if (!cur || (!punct && speaker !== cur.speaker)) {
      cur = { speaker, text: "", start: it.StartTime ?? start, end: it.EndTime ?? end };
      pieces.push(cur);
    }
    cur.text += punct || !cur.text ? content : ` ${content}`;
    if (it.EndTime != null) cur.end = it.EndTime;
  }
  if (pieces.length === 0 && fallbackText.trim()) {
    pieces.push({ speaker: lastSpeaker, text: fallbackText.trim(), start, end });
  }
  return pieces;
}

/**
 * Start transcribing audio for a meeting.
 * @param meetingId - Meeting session ID
 * @param audioChunks - AsyncIterable of WebM audio chunks from bot WebSocket
 */
export async function startTranscription(
  meetingId: string,
  audioChunks: AsyncIterable<Buffer>
): Promise<void> {
  console.log(`[Transcribe] Starting pt-BR transcription for meeting ${meetingId}`);

  const segments: TranscriptSegment[] = [];
  let failure: unknown;
  let lastSpeaker = "spk_0";

  try {
    const pcmStream = webmToPcmStream(audioChunks);

    async function* audioStreamGenerator(): AsyncGenerator<AudioStream> {
      for await (const chunk of pcmStream) {
        yield { AudioEvent: { AudioChunk: chunk } };
      }
    }

    const command = new StartStreamTranscriptionCommand({
      LanguageCode: "pt-BR",
      MediaEncoding: "pcm",
      MediaSampleRateHertz: 16000,
      AudioStream: audioStreamGenerator(),
      ShowSpeakerLabel: true,
      EnableChannelIdentification: false,
    });

    const response = await transcribeClient.send(command);

    for await (const event of response.TranscriptResultStream as AsyncIterable<TranscriptResultStream>) {
      for (const result of event.TranscriptEvent?.Transcript?.Results ?? []) {
        const alt = result.Alternatives?.[0];
        if (!alt || result.IsPartial) continue; // só resultados finais são gravados

        const pieces = splitBySpeaker(alt.Items, alt.Transcript ?? "", lastSpeaker, result.StartTime ?? 0, result.EndTime ?? 0);
        for (const p of pieces) {
          lastSpeaker = p.speaker;
          const segment: TranscriptSegment = {
            meetingId,
            speakerLabel: p.speaker,
            text: p.text,
            startTime: p.start,
            endTime: p.end,
            isPartial: false,
          };
          await storage.saveTranscriptSegment(segment);
          segments.push(segment);
          console.log(`[Transcribe] [${p.speaker}] ${p.text}`);
        }
      }
    }
  } catch (err) {
    failure = err;
    console.error(`[Transcribe] Error for meeting ${meetingId}:`, err);
  }

  // O resumo cobre o que foi transcrito, mesmo se o stream caiu no meio. Uma falha aqui
  // é registrada, mas nunca esconde o erro original da transcrição.
  if (segments.length > 0) {
    console.log(`[Transcribe] Generating summary for ${segments.length} segments...`);
    try {
      await generateSummary(meetingId, segments);
    } catch (err) {
      console.error(`[Transcribe] Summary failed for meeting ${meetingId}:`, err);
      failure ??= err;
    }
  }
  if (failure) throw failure;
}

/**
 * Convert WebM/Opus audio stream to PCM 16-bit 16kHz via ffmpeg.
 * Respeita backpressure na escrita e encerra o ffmpeg ao terminar ou em erro.
 */
async function* webmToPcmStream(webmChunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const ffmpeg = spawn(
    "ffmpeg",
    ["-i", "pipe:0", "-ar", "16000", "-ac", "1", "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1"],
    { stdio: ["pipe", "pipe", "ignore"] }
  );
  ffmpeg.on("error", (err) => console.error("[Transcribe] ffmpeg:", err.message));
  ffmpeg.stdin.on("error", () => {}); // EPIPE quando o ffmpeg encerra antes do fim do áudio

  const feeder = (async () => {
    try {
      for await (const chunk of webmChunks) {
        if (ffmpeg.stdin.destroyed) break;
        if (!ffmpeg.stdin.write(chunk)) {
          await Promise.race([once(ffmpeg.stdin, "drain"), once(ffmpeg.stdin, "close")]);
        }
      }
    } catch {
      // stdin fechado: o loop de leitura abaixo termina quando o ffmpeg sair
    } finally {
      if (!ffmpeg.stdin.destroyed) ffmpeg.stdin.end();
    }
  })();

  // 8 KB = 256 ms de PCM 16 kHz mono 16 bits.
  const CHUNK_SIZE = 8192;
  let buffer = Buffer.alloc(0);
  try {
    for await (const data of ffmpeg.stdout) {
      buffer = Buffer.concat([buffer, data as Buffer]);
      while (buffer.length >= CHUNK_SIZE) {
        yield buffer.subarray(0, CHUNK_SIZE);
        buffer = buffer.subarray(CHUNK_SIZE);
      }
    }
    if (buffer.length > 0) yield buffer;
  } finally {
    ffmpeg.kill("SIGKILL");
    // Não aguarda o feeder: ele pode estar parado esperando o próximo chunk do WebSocket,
    // que o servidor fecha logo depois. Ao receber o próximo chunk ele vê o stdin destruído e sai.
    void feeder;
  }
}
