// Wire format limits. Keep the corresponding relay limits in sync.
// File bytes and metadata are both encrypted; only kind/size of ciphertext is visible.
export const MAX_MEDIA_BYTES = 2 * 1024 * 1024;
export const MAX_MEDIA_HEADER_BYTES = 4096;

const PHOTOS = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif',
};
const DOCUMENTS = {
  pdf: 'application/pdf', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function mediaMetadata(fileName, size, kind) {
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 200 ||
      /[\\/]/.test(fileName) || [...fileName].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new Error('Invalid file name.');
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_MEDIA_BYTES) {
    throw new Error('Choose a non-empty file up to 2 MB.');
  }
  const extension = fileName.split('.').pop().toLowerCase();
  const formats = kind === 'image' ? PHOTOS : kind === 'file' ? DOCUMENTS : {};
  const mimeType = Object.hasOwn(formats, extension) ? formats[extension] : null;
  if (!mimeType) throw new Error('That file format is not supported.');
  return { kind, fileName, size, mimeType };
}
