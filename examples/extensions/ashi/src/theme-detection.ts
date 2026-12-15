/** Infer the terminal canvas from an OSC 11 response (BEL or ST terminated). */
export function parseBackground(input: string): "light" | "dark" | undefined {
  const match = /^\x1b\]11;rgb:([\da-fA-F]{1,4})\/([\da-fA-F]{1,4})\/([\da-fA-F]{1,4})(?:\x07|\x1b\\)$/.exec(input);
  if (!match) return undefined;

  const channels = match.slice(1).map((hex) => {
    const max = 16 ** hex.length - 1;
    return parseInt(hex, 16) / max;
  });
  const [r, g, b] = channels;
  // Relative luminance, after converting sRGB channels to linear light.
  const linear = (c: number) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  return luminance >= 0.18 ? "light" : "dark";
}

/** Infer the background from the conventional COLORFGBG foreground;background value. */
export function envBackground(value: string | undefined): "light" | "dark" | undefined {
  if (value === undefined) return undefined;
  const fields = value.split(";");
  if (fields.length < 2) return undefined;
  const background = fields.at(-1);
  if (!background || !/^\d+$/.test(background)) return undefined;
  const index = Number(background);
  if (!Number.isSafeInteger(index) || index < 0 || index > 15) return undefined;
  return index === 8 || index < 7 ? "dark" : "light";
}
