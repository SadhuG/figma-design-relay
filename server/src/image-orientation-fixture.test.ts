/** Test fixture: JPEG headers carrying an EXIF Orientation. Holds no tests. */
/** A JPEG prefix with an Exif APP1 block holding one Orientation entry, then a frame header. */
export function jpegWithOrientation(
  orientation: number,
  opts: { little?: boolean; width?: number; height?: number } = {}
): Buffer {
  const little = opts.little ?? false;
  const u16 = (n: number) => (little ? [n & 255, n >> 8] : [n >> 8, n & 255]);
  const u32 = (n: number) =>
    little ? [n & 255, (n >> 8) & 255, 0, 0] : [0, 0, (n >> 8) & 255, n & 255];
  const tiff = [
    ...(little ? [0x49, 0x49] : [0x4d, 0x4d]),
    ...u16(42),
    ...u32(8),
    ...u16(1),
    ...u16(0x0112),
    ...u16(3),
    ...u32(1),
    ...u16(orientation),
    0,
    0,
    ...u32(0),
  ];
  const exif = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const w = opts.width ?? 16;
  const h = opts.height ?? 8;
  return Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xe1,
    (exif.length + 2) >> 8,
    (exif.length + 2) & 255,
    ...exif,
    0xff,
    0xc0,
    0,
    17,
    8,
    h >> 8,
    h & 255,
    w >> 8,
    w & 255,
    3,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ]);
}
