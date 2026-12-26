/**
 * A player's height, read from any spelling a card holds and written in one unit.
 *
 * Cards rated before heights were normalized hold them as written at the time ("5'9\"", "1.78 m",
 * "178 cm (5 ft 10 in)"), so every place that shows a height goes through `formatHeight`. The unit
 * is an argument so a user setting can choose it later.
 */

export type HeightUnit = 'cm' | 'ft';

export const DEFAULT_HEIGHT_UNIT: HeightUnit = 'cm';

const plausible = (cm: number): number | null => (cm >= 120 && cm <= 230 ? Math.round(cm) : null);

/** Centimetres, or null when the text holds no plausible height. A metric figure wins over feet, which are rounder. */
export const parseHeightCm = (raw: string | null | undefined): number | null => {
  const text = String(raw ?? '');
  const cm = text.match(/(\d{3}(?:\.\d+)?)\s*cm\b/i) ?? text.match(/^\s*(\d{3})\s*$/);
  if (cm) return plausible(Number(cm[1]));
  const metres = text.match(/(\d[.,]\d{1,2})\s*m\b/i);
  if (metres) return plausible(Number(metres[1].replace(',', '.')) * 100);
  const feet = text.match(/(\d)\s*(?:'|’|′|ft\b|feet\b|foot\b)\s*(\d{1,2}(?:\.\d+)?)?/i);
  if (feet) return plausible((Number(feet[1]) * 12 + Number(feet[2] ?? 0)) * 2.54);
  return null;
};

/** The height in one unit ("178 cm" or "5'10\""), or null when there is none to show. */
export const formatHeight = (
  raw: string | null | undefined,
  unit: HeightUnit = DEFAULT_HEIGHT_UNIT,
): string | null => {
  const cm = parseHeightCm(raw);
  if (cm === null) return null;
  if (unit === 'cm') return `${cm} cm`;
  const inches = Math.round(cm / 2.54);
  return `${Math.floor(inches / 12)}'${inches % 12}"`;
};
