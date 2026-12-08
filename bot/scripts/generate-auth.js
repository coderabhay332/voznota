// Run once: node scripts/generate-auth.js
// O arquivo gerado (auth.json) contém a sessão da conta Google do bot.
// Mantenha em segredo: ele está no .gitignore, NÃO faça commit. Monte-o no
// servidor/containers como volume somente leitura (/app/auth.json).
//
// Equivalente à abordagem do Otter: o bot usa uma conta Google real.

import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";

// Em container o caminho é /app/auth.json; localmente, ./auth.json.
const OUTPUT = process.env.AUTH_FILE || path.resolve("auth.json");

const browser = await chromium.launch({
  headless: false, // o login precisa ser manual
  ignoreDefaultArgs: ["--enable-automation"],
  args: ["--disable-blink-features=AutomationControlled"],
});

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("https://accounts.google.com/");

  console.log("\nLog in with the VozNota bot Google account, then press Enter");
  console.log("(Faça login com a conta Google do bot VozNota e pressione Enter.)");
  console.log("Dica: defina o nome da conta como 'VozNota' (é o nome exibido no Meet).\n");

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await rl.question("");
  rl.close();

  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  await context.storageState({ path: OUTPUT });
  fs.chmodSync(OUTPUT, 0o600);
  console.log(`✅ Sessão salva em ${OUTPUT}`);
} finally {
  await browser.close();
}
