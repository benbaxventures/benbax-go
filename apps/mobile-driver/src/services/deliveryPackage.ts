/** How package sizes read to a rider. Matches the customer app's names. */
export type PackageSize = 'SMALL' | 'MEDIUM' | 'LARGE';

const LABELS: Record<PackageSize, string> = {
  SMALL: 'Small',
  MEDIUM: 'Medium',
  LARGE: 'Large',
};

export function packageSizeLabel(size: PackageSize) {
  return LABELS[size] ?? 'Small';
}
