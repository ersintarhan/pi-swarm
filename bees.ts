import { crc32, deflateSync } from "node:zlib";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { allocateImageId, getCellDimensions, parseColor, renderImage } from "@earendil-works/pi-tui";

const colors = ["#f7d45f", "#e466a6", "#708bff", "#f1a252", "#64c4a5", "#b49ae0"];
const shades = ["#b95c32", "#a93476", "#434ab0", "#b7412f", "#326e57", "#6c508a"];
const names = colors.map(parseColor);
const darkNames = shades.map(parseColor);
export const beeFrameMs = 200;
const spriteWidth = 25;
const spriteHeight = 17;
const sleep = ["zzzz", "..z.", ".z..", "zzzz"];
const body = [
  ".....l.................",
  "...l.l.l...............",
  "...sgsgs...............",
  "..slllgdsgdsdd.........",
  ".sllgllgsygdyssdd......",
  "sglgggggsygdyysdd......",
  "sggkkgggsygdyysdd......",
  "sgggggggsygdyysddd.....",
  ".sggggggsygdyysdd......",
  ".ssgyggdsygdyssdd......",
  "..ssyyddsyddssdd.......",
  "....ssddsydddd.........",
  "......ddddddd..........",
];
const wings = [
  { x: 16, y: 6, art: [".wwww..", "zwwwwwz", "...zzzz"] },
  { x: 13, y: 1, art: ["..wh.....", ".whww....", "zhwwwww..", "zwhwzhhz.", "zwhhwhwzz", ".zwwwwzz.", "..zzz...."] },
  { x: 13, y: 1, art: ["...wh....", "..whww...", ".whwwwww.", "zwhwzwhzz", "zhwzzhwz.", "zwzz.zw..", "..zzz...."] },
];
const frames = new Map<string, string>();

export function beeColor(index: number, theme: Theme) {
  return (theme.appearance === "light" ? darkNames : names)[index];
}

function chunk(type: string, bytes: Buffer) {
  const data = Buffer.concat([Buffer.alloc(4), Buffer.from(type), bytes, Buffer.alloc(4)]);
  data.writeUInt32BE(bytes.length);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}

type Bee = { col: number; color: number; pose: number; sleeping?: boolean };

// One transparent Kitty image per row: Pi tracks only one placement per rendered line.
export function beeImage(bees: Bee[], cells: number, rows: number) {
  if (!bees.length) return "";
  const { widthPx: cellW, heightPx: cellH } = getCellDimensions();
  const columns = bees.at(-1)!.col + cells;
  const key = JSON.stringify([cellW, cellH, cells, rows, bees]);
  const cached = frames.get(key);
  if (cached) return cached;
  const widthPx = columns * cellW;
  const heightPx = rows * cellH;
  const stride = 1 + widthPx * 4;
  const data = Buffer.alloc(stride * heightPx);
  const scale = Math.min((cells - 1) * cellW / spriteWidth, heightPx / spriteHeight);
  const y = Math.floor((heightPx - scale * spriteHeight) / 2);
  for (const { col, color, pose, sleeping } of bees) {
    const x = col * cellW + Math.floor((cells * cellW - scale * spriteWidth) / 2);
    const palette: Record<string, string> = {
      d: "#45262a", k: "#201720", l: color === 0 ? "#fff0b7" : "#f6d9fa", e: "#fff9e8",
      g: colors[color], s: shades[color], y: color === 0 ? "#ec9740" : colors[color],
      w: "#a8b5ce", h: "#edf0f6", z: "#74819c",
    };
    const draw = (art: string[], dx: number, dy: number) => {
      for (const [j, row] of art.entries()) {
        for (const [i, pixel] of [...row].entries()) {
          if (pixel === ".") continue;
          const rgba = Number.parseInt(palette[pixel].slice(1) + "ff", 16);
          const left = x + Math.round((dx + i) * scale);
          const right = x + Math.round((dx + i + 1) * scale);
          const top = y + Math.round((dy + j) * scale);
          const bottom = y + Math.round((dy + j + 1) * scale);
          for (let py = top; py < bottom; py++) {
            for (let px = left; px < right; px++) data.writeUInt32BE(rgba, py * stride + 1 + px * 4);
          }
        }
      }
    };
    draw(body, 3, 4);
    if (pose) draw(["e"], 6, 9);
    else if (sleeping) draw(sleep, 0, 0);
    const wing = wings[pose];
    draw(wing.art, wing.x, wing.y);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(widthPx, 0);
  ihdr.writeUInt32BE(heightPx, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(data)), chunk("IEND", Buffer.alloc(0)),
  ]);
  const image = renderImage(png.toString("base64"), { widthPx, heightPx }, {
    maxWidthCells: columns, maxHeightCells: rows, imageId: allocateImageId(), moveCursor: false,
  });
  if (!image) return "";
  if (frames.size >= 48) frames.delete(frames.keys().next().value!);
  frames.set(key, image.sequence);
  return image.sequence;
}
