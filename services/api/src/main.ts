import { createApp } from "./app";

async function main() {
  const app = await createApp();
  try {
    const port = Number(process.env.API_PORT ?? "3200");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("API_PORT must be a valid TCP port");
    await app.listen(port, "127.0.0.1");
    console.log(`Vexel demo API listening on http://127.0.0.1:${port}/v1`);
  } catch (error) {
    await app.close();
    throw error;
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : "API startup failed");
  process.exitCode = 1;
});
