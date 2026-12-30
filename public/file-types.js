const TYPES = {
  avif: 'image/avif',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  m4a: 'audio/mp4',
  m4v: 'video/mp4',
  mov: 'video/mp4',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  pdf: 'application/pdf',
  png: 'image/png',
  wav: 'audio/wav',
  webm: 'video/webm',
  webp: 'image/webp',
};

const TEXT_EXTENSIONS = new Set(
  'c conf cpp cs css csv go h html ini java js json jsx log md php py rb rs sh sql svg ts tsx txt xml yaml yml'.split(' '),
);

export function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function previewType(name) {
  const extension = extensionOf(name);
  if (TEXT_EXTENSIONS.has(extension)) return 'text/plain; charset=utf-8';
  return Object.hasOwn(TYPES, extension) ? TYPES[extension] : undefined;
}
