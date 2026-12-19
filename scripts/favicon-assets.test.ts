import { readFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";

const PUBLIC_DIR = path.join(process.cwd(), "public");

function readPublic(name: string): Buffer {
  return readFileSync(path.join(PUBLIC_DIR, name));
}

async function rawRgba(input: Buffer, size?: number) {
  let pipeline = sharp(input, size ? { density: 288 } : undefined);
  if (size) pipeline = pipeline.resize(size, size);
  const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return {
    data,
    height: info.height,
    width: info.width,
    pixel(x: number, y: number) {
      const offset = (y * info.width + x) * 4;
      return {
        a: data[offset + 3]!,
        b: data[offset + 2]!,
        g: data[offset + 1]!,
        r: data[offset]!
      };
    }
  };
}

function extractIcoPng(ico: Buffer): Buffer {
  expect(ico.readUInt16LE(0)).toBe(0);
  expect(ico.readUInt16LE(2)).toBe(1);
  expect(ico.readUInt16LE(4)).toBe(1);
  expect(ico.readUInt8(6)).toBe(32);
  expect(ico.readUInt8(7)).toBe(32);
  const size = ico.readUInt32LE(14);
  const offset = ico.readUInt32LE(18);
  const png = ico.subarray(offset, offset + size);
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  return png;
}

describe("favicon and app icon assets", () => {
  it.each(["favicon.svg", "favicon-alert.svg"])(
    "%s renders a transparent glyph that adapts to dark color scheme",
    async (filename) => {
      const buffer = readPublic(filename);
      const source = buffer.toString("utf8");
      expect(source).toContain('viewBox="0 0 32 32"');
      expect(source).toMatch(/@media\s*\(prefers-color-scheme:\s*dark\)/u);
      expect(source).toContain("#1a1b1e");
      expect(source).toContain("#ececee");

      const image = await rawRgba(buffer, 32);
      // Edges and corners stay transparent so browser tab plates (including Safari's
      // circular vertical-tab plate) never show a boxed tile inside a circle.
      for (const [x, y] of [[0, 0], [31, 0], [0, 31], [31, 31], [16, 0], [0, 16], [31, 16], [16, 31]] as const) {
        expect(image.pixel(x, y).a, `${filename} edge (${x},${y})`).toBe(0);
      }
      // Interior of the Q loop is also transparent (no filled background tile).
      expect(image.pixel(14, 14).a, `${filename} Q interior`).toBe(0);

      // The Q stroke is present and rendered in dark ink by default.
      const stroke = image.pixel(7, 14);
      expect(stroke.a).toBeGreaterThan(200);
      expect(stroke.r).toBeLessThan(40);
      expect(stroke.g).toBeLessThan(40);
      expect(stroke.b).toBeLessThan(40);
    }
  );

  it("favicon-alert.svg adds an unread dot with a transparent cutout around the Q corner", async () => {
    const base = await rawRgba(readPublic("favicon.svg"), 32);
    const alert = await rawRgba(readPublic("favicon-alert.svg"), 32);

    // Dot center at (25, 7) is transparent in the base favicon and opaque dark ink in the alert variant.
    expect(base.pixel(25, 7).a).toBe(0);
    expect(alert.pixel(25, 7).a).toBeGreaterThan(240);
    expect(alert.pixel(25, 7).r).toBeLessThan(40);

    // The Q's upper-right rounded corner is opaque in the base favicon and
    // masked fully transparent in the alert variant so the dot stays separated.
    for (const [x, y] of [[20, 7], [21, 9], [22, 10]] as const) {
      expect(base.pixel(x, y).a, `base corner (${x},${y})`).toBeGreaterThan(200);
      expect(alert.pixel(x, y).a, `alert cutout (${x},${y})`).toBe(0);
    }
  });

  it("favicon.ico is a 32x32 transparent PNG fallback matching favicon.svg", async () => {
    const png = extractIcoPng(readPublic("favicon.ico"));
    const icoImage = await rawRgba(png);
    const svgImage = await rawRgba(readPublic("favicon.svg"), 32);

    expect(icoImage.width).toBe(32);
    expect(icoImage.height).toBe(32);
    for (const [x, y] of [[0, 0], [31, 0], [0, 31], [31, 31], [14, 14]] as const) {
      expect(icoImage.pixel(x, y).a, `favicon.ico transparent (${x},${y})`).toBe(0);
    }
    expect(icoImage.data.equals(svgImage.data)).toBe(true);
  });

  it("keeps app and PWA icons as filled graphite tiles", async () => {
    const iconSvg = readPublic("icon.svg").toString("utf8");
    expect(iconSvg).toContain('<rect width="32" height="32" rx="8" fill="#1a1b1e"/>');

    for (const [filename, size] of [
      ["apple-touch-icon.png", 180],
      ["icon-192.png", 192],
      ["icon-512.png", 512]
    ] as const) {
      const image = await rawRgba(readPublic(filename));
      expect(image.width, filename).toBe(size);
      expect(image.height, filename).toBe(size);
      // Center of the Q loop sits on the opaque graphite tile (#1a1b1e = 26,27,30).
      const center = image.pixel(Math.round(size * 0.45), Math.round(size * 0.45));
      expect(center.a, `${filename} tile opacity`).toBe(255);
      expect(center.r, `${filename} tile red`).toBe(26);
      expect(center.g, `${filename} tile green`).toBe(27);
      expect(center.b, `${filename} tile blue`).toBe(30);
    }
  });
});
