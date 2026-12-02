#!/usr/bin/env node
import crypto from "crypto";

const SCRYPT_PREFIX = "scrypt";
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SALT_BYTES = 16;
const KEY_LENGTH = 64;
const SCRYPT_MAX_MEM = 64 * 1024 * 1024;
const MIN_PASSWORD_LENGTH = 8;

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(SALT_BYTES);
    crypto.scrypt(
      password,
      salt,
      KEY_LENGTH,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAX_MEM },
      (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(
          `${SCRYPT_PREFIX}:${SCRYPT_N}:${SCRYPT_R}:${SCRYPT_P}:${salt.toString("hex")}:${derivedKey.toString("hex")}`
        );
      }
    );
  });
}

function readFromStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      resolve(data.replace(/\r?\n$/, ""));
    });
    process.stdin.on("error", reject);
  });
}

function promptHidden(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error("Interactive prompt requires a TTY. Use --stdin to pipe a password."));
      return;
    }

    process.stderr.write(promptText);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const onData = (ch) => {
      for (const char of ch) {
        if (char === "\r" || char === "\n") {
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stderr.write("\n");
          resolve(value);
          return;
        }
        if (char === "\u0003") {
          // Ctrl+C
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stderr.write("\nAborted.\n");
          process.exit(130);
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };

    stdin.on("data", onData);
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(
      "Usage: npm run hash-password [-- --stdin]\n\n" +
        "Generates a salted scrypt password hash for ADMIN_PASSWORD_HASH or NORMAL_PASSWORD_HASH.\n" +
        "Options:\n" +
        "  --stdin   Read the password from standard input (for non-interactive use)\n"
    );
    return;
  }

  let password;
  if (args.includes("--stdin") || !process.stdin.isTTY) {
    password = await readFromStdin();
  } else {
    const first = await promptHidden("Enter password (min 8 chars): ");
    const confirm = await promptHidden("Confirm password: ");
    if (first !== confirm) {
      console.error("Error: Passwords do not match.");
      process.exit(1);
    }
    password = first;
  }

  if (!password || password.trim().length < MIN_PASSWORD_LENGTH) {
    console.error(
      `Error: Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`
    );
    process.exit(1);
  }

  const hash = await hashPassword(password);
  console.log(hash);
}

main().catch((err) => {
  console.error("Error generating password hash:", err?.message ?? err);
  process.exit(1);
});
