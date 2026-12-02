#!/usr/bin/env node
import crypto from "crypto";

const TOKEN_PREFIX = "rpis_";
const TOKEN_RANDOM_BYTES = 32; // 256-bit entropy

function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(
      "Usage: npm run generate-agent-token\n\n" +
        "Generates a 256-bit random Bearer token for remote scanner agents\n" +
        "(scripts/remote-scan-agent.py) along with its SHA-256 hash for .env.\n"
    );
    return;
  }

  const token = `${TOKEN_PREFIX}${crypto
    .randomBytes(TOKEN_RANDOM_BYTES)
    .toString("hex")}`;
  const digest = crypto.createHash("sha256").update(token, "utf8").digest("hex");
  const envLine = `REMOTE_SCAN_AGENT_TOKEN_HASH=sha256:${digest}`;

  console.log("");
  console.log("=== Remote Scan Agent Token Generated ===");
  console.log("");
  console.log("1. Add this line to your Raspberry Pi .env file (and restart rpi-mon-station):");
  console.log(`   ${envLine}`);
  console.log("");
  console.log("2. Save this plaintext token securely for your laptop agent (shown once):");
  console.log(`   ${token}`);
  console.log("");
  console.log("3. Example usage on your laptop:");
  console.log(`   export RPI_STAT_AGENT_TOKEN="${token}"`);
  console.log(
    `   python3 scripts/remote-scan-agent.py agent --url https://<your-rpi-mon-station-url> --name "My Laptop"`
  );
  console.log("");
}

main();
