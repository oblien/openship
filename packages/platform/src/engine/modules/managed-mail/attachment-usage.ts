import { AppError } from "@repo/core";
import { MAIL_ATTACHMENT_LIMITS as limits, type MailSendRequest } from "@repo/contracts/managed-mail";

const MiB = 1024 * 1024;
const unsafeFilename = /(?:^\.{1,2}$|[. ]$|[<>:"|?*]|[\u202a-\u202e\u2066-\u2069]|\.(?:exe|com|bat|cmd|msi|ps1|vbs|scr|js|jar|hta|html?|svgz?|lnk|sh)$)/i;
const unsafeType = /^(?:message\/|multipart\/|text\/(?:html|javascript)$|image\/svg\+xml$|application\/(?:x-msdownload|x-dosexec|x-executable|javascript|x-sh|x-shellscript|xhtml\+xml)$)/i;

/** Charge actual file bytes once per recipient, excluding Base64 padding and message bodies. */
export function attachmentSendsPerRecipient(message: Pick<MailSendRequest, "attachments" | "references" | "html">) {
  if (message.references && message.references.join(" ").length > 986)
    throw new AppError("The References header exceeds 986 characters.", 400, "mail_invalid_thread");

  let total = 0;
  const ids = new Set<string>();
  for (const file of message.attachments ?? []) {
    const { filename, content, contentType, disposition, contentId } = file;
    if (!filename.trim() || Buffer.byteLength(filename) > 255 || unsafeFilename.test(filename) || unsafeType.test(contentType))
      throw new AppError("Unsupported attachment filename or type.", 400, "mail_invalid_attachment");
    const inline = disposition === "inline";
    if ((inline && (!message.html || !contentId || !/^image\//i.test(contentType))) ||
        (contentId && (!inline || ids.has(contentId.toLowerCase()))))
      throw new AppError("Inline images need HTML and a unique content ID.", 400, "mail_invalid_attachment");
    if (contentId) ids.add(contentId.toLowerCase());

    // Buffer.from alone accepts whitespace, malformed padding and the URL-safe alphabet.
    const data = Buffer.from(content, "base64");
    if (!data.length || data.toString("base64") !== content)
      throw new AppError("Supply standard padded Base64 file content.", 400, "mail_invalid_attachment");
    // Reject common executable signatures even if renamed. This is not a malware scanner.
    const signature = data.toString("latin1", 0, 4);
    if (signature.startsWith("MZ") || signature === "\x7fELF")
      throw new AppError("Executable attachments are not supported.", 400, "mail_invalid_attachment");
    total += data.length;
    if (data.length > limits.perFile || total > limits.combined)
      throw new AppError("Attachments may be up to 2 MiB each and 5 MiB combined.", 413, "mail_attachment_too_large");
  }
  return Math.ceil(total * 10 / MiB);
}
