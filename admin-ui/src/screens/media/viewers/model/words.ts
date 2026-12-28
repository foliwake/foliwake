// A model in words, for whoever compares two versions or does not see it.
import type { ModelContents } from './contents';

const UNITS = [
  { name: 'm', metres: 1 },
  { name: 'cm', metres: 0.01 },
  { name: 'mm', metres: 0.001 },
] as const;

const exact = new Intl.NumberFormat('en');
const rounded = new Intl.NumberFormat('en', { maximumSignificantDigits: 3 });

/** "4.56 m wide, 1.43 m high, 1.9 m deep", all in the unit that suits the longest side. */
function sizeText(size: ModelContents['size']): string {
  const longest = Math.max(...size);
  const unit = UNITS.find(({ metres }) => longest >= metres) ?? UNITS[2];
  const [width, height, depth] = size.map((side) => `${rounded.format(side / unit.metres)} ${unit.name}`);
  return `${width} wide, ${height} high, ${depth} deep`;
}

const counted = (count: number, one: string): string => `${exact.format(count)} ${count === 1 ? one : `${one}s`}`;

function animationsText(count: number): string {
  if (count === 0) return 'no animations';
  return `${counted(count, 'animation')}, not played here`;
}

export function contentsText({ size, triangles, materials, animations }: ModelContents): string {
  const parts = [counted(triangles, 'triangle'), counted(materials, 'material'), animationsText(animations)];
  return [sizeText(size), ...parts].join(' · ');
}
