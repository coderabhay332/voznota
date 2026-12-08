/**
 * Amazon Transcribe Streaming — pt-BR integration
 *
 * Receives WebM/Opus audio chunks from the bot via WebSocket,
 * converts to PCM, and streams to Amazon Transcribe (pt-BR) in real-time.
 *
 * Uses AWS Bedrock credits — $0.006/min for pt-BR.
 * Speaker diarization: up to 10 speakers per meeting.
 */

import {
  TranscribeStreamingClient,
  StartStreamTranscriptionCommand,
  TranscriptResultStream,
  AudioStream,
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

  try {
    // Convert WebM/Opus chunks to PCM for Transcribe
    // Note: Transcribe Streaming requires PCM 16-bit 16kHz
    const pcmStream = webmToPcmStream(audioChunks);

    // Build the audio stream for Transcribe API
    async function* audioStreamGenerator(): AsyncGenerator<AudioStream> {
      for await (const chunk of pcmStream) {
        yield { AudioEvent: { AudioChunk: chunk } };
      }
    }

    const command = new StartStreamTranscriptionCommand({
      LanguageCode: "pt-BR",         // Hardcoded pt-BR — no LID (unlike Otter's lidEnabled=true)
      MediaEncoding: "pcm",
      MediaSampleRateHertz: 16000,
      AudioStream: audioStreamGenerator(),
      ShowSpeakerLabel: true,        // Speaker diarization
      NumberOfChannels: 1,
      EnableChannelIdentification: false,
      // Vocabulary filter for Brazilian Portuguese profanity (optional)
      // VocabularyFilterName: "voznota-ptbr-filter",
    });

    const response = await transcribeClient.send(command);

    // Process real-time transcript results
    for await (const event of response.TranscriptResultStream as AsyncIterable<TranscriptResultStream>) {
      if (!event.TranscriptEvent?.Transcript?.Results) continue;

      for (const result of event.TranscriptEvent.Transcript.Results) {
        if (!result.Alternatives?.[0]) continue;

        const text = result.Alternatives[0].Transcript || "";
        const isPartial = result.IsPartial || false;
        const speakerLabel = result.Alternatives[0].Items?.[0]?.Speaker || "speaker_0";

        const segment: TranscriptSegment = {
          meetingId,
          speakerLabel,
          text,
          startTime: result.StartTime || 0,
          endTime: result.EndTime || 0,
          isPartial,
        };

        // Save final (non-partial) segments to DB
        if (!isPartial) {
          await storage.saveTranscriptSegment(segment);
          segments.push(segment);
          console.log(`[Transcribe] [${speakerLabel}] ${text}`);
        }
      }
    }
  } catch (err) {
    console.error(`[Transcribe] Error for meeting ${meetingId}:`, err);
    throw err;
  } finally {
    // Generate summary after transcription completes
    if (segments.length > 0) {
      console.log(`[Transcribe] Generating summary for ${segments.length} segments...`);
      await generateSummary(meetingId, segments);
    }
  }
}

/**
 * Convert WebM/Opus audio stream to PCM 16-bit 16kHz.
 *
 * Uses ffmpeg subprocess for reliable WebM→PCM conversion.
 * Amazon Transcribe Streaming requires raw PCM — it cannot accept WebM directly.
 */
async function* webmToPcmStream(
  webmChunks: AsyncIterable<Buffer>
): AsyncGenerator<Buffer> {
  const { spawn } = await import("child_process");

  const ffmpeg = spawn("ffmpeg", [
    "-i", "pipe:0",           // stdin = WebM input
    "-ar", "16000",           // resample to 16kHz
    "-ac", "1",               // mono
    "-f", "s16le",            // PCM 16-bit little-endian
    "-acodec", "pcm_s16le",
    "pipe:1",                 // stdout = PCM output
  ], {
    stdio: ["pipe", "pipe", "ignore"],
  });

  // Feed WebM chunks to ffmpeg stdin
  (async () => {
    for await (const chunk of webmChunks) {
      ffmpeg.stdin.write(chunk);
    }
    ffmpeg.stdin.end();
  })();

  // Yield PCM chunks from ffmpeg stdout
  // Buffer in 8KB chunks (500ms of 16kHz mono PCM)
  const CHUNK_SIZE = 8192;
  let buffer = Buffer.alloc(0);

  for await (const data of ffmpeg.stdout) {
    buffer = Buffer.concat([buffer, data as Buffer]);
    while (buffer.length >= CHUNK_SIZE) {
      yield buffer.subarray(0, CHUNK_SIZE);
      buffer = buffer.subarray(CHUNK_SIZE);
    }
  }

  // Flush remaining
  if (buffer.length > 0) {
    yield buffer;
  }
}
