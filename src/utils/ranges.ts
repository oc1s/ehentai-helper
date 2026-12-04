export const normalizeRanges = (ranges: [number, number][]) =>
  ranges
    .map(([start, end]) => [Math.min(start, end), Math.max(start, end)] as [number, number])
    .sort(([a], [b]) => a - b)
    .reduce<[number, number][]>((merged, range) => {
      const prev = merged[merged.length - 1];
      if (!prev || range[0] > prev[1] + 1) {
        merged.push(range);
        return merged;
      }
      prev[1] = Math.max(prev[1], range[1]);
      return merged;
    }, []);
