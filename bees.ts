import { crc32, deflateSync } from "node:zlib";
import { allocateImageId, renderImage } from "@earendil-works/pi-tui";

const colors = [0xffbf37, 0x68d4ff, 0xff9278, 0x8cecaa, 0xc5a0ff, 0xff90be, 0x49d9cf];
const frames = new Map<string, string>();

function chunk(type: string, bytes: Buffer) {
  const data = Buffer.concat([Buffer.alloc(4), Buffer.from(type), bytes, Buffer.alloc(4)]);
  data.writeUInt32BE(bytes.length);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}

// Small transparent RGBA sprites for Pi's Kitty renderer, one cached image per pose.
export function beeCard(index: number, wingsUp = false) {
  const queen = index < 0;
  const key = `${index}:${wingsUp}`;
  const cached = frames.get(key);
  if (cached) return cached;
  const palette = [0, 0x211c2cff, colors[queen ? 0 : index % colors.length] * 256 + 255, 0xcbf4ffff, 0xffeb97ff];
  const pixels = [
    ...(queen ? [".....4.4.4.....", ".....22222....."] : []),
    ...(wingsUp
      ? ["..33.......33..", ".3333.111.3333.", "..33312221333..", "....1222221...."]
      : ["...............", "......111......", ".....12221.....", ".3331222221333."]),
    ".3331212121333.",
    "..33122222133..",
    "....1111111....",
    ".....12221.....",
    "......111......",
    ".......1.......",
  ];
  const widthPx = pixels[0].length,
    heightPx = pixels.length;
  const data = Buffer.alloc(heightPx * (1 + widthPx * 4));
  pixels.forEach((row, y) =>
    [...row].forEach((c, x) => {
      if (c !== ".") data.writeUInt32BE(palette[Number(c)], y * (1 + widthPx * 4) + 1 + x * 4);
    }),
  );
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from([0, 0, 0, widthPx, 0, 0, 0, heightPx, 8, 6, 0, 0, 0])),
    chunk("IDAT", deflateSync(data)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const image = renderImage(
    png.toString("base64"),
    { widthPx, heightPx },
    {
      maxWidthCells: queen ? 7 : 3,
      maxHeightCells: queen ? 3 : 1,
      imageId: allocateImageId(),
      moveCursor: false,
    },
  );
  if (!image) return "";
  frames.set(key, image.sequence);
  return image.sequence;
}
