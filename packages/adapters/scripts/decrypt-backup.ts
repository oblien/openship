/** Offline recovery for one downloaded object. No database or network access. */
import { createReadStream } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { openEncryptedBackup } from "../src/backup/common/encryption";

const [organization, key, input, output] = process.argv.slice(2);
if (!organization || !key || !input || !output) {
  throw new Error("Expected organization ID, recorded object key, input path and new output path");
}
const file = await open(output, "wx", 0o600);
let complete = false;
try {
  const plaintext = await openEncryptedBackup(createReadStream(input), organization, key);
  await pipeline(plaintext, file.createWriteStream());
  complete = true;
} finally {
  await file.close();
  if (!complete) await unlink(output);
}
