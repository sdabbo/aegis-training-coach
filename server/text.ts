// Name matching that ignores case, accents and punctuation: "Großer Solstein" equals "grosser solstein"
export function normalizeName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// True when every word of the query appears in the name ("salfeins hike" finds "Salfeins Hike 2024")
export function containsWords(name: string, query: string): boolean {
  const words = normalizeName(query).split(' ').filter(Boolean);
  const normalized = ` ${normalizeName(name)} `;
  return words.length > 0 && words.every(word => normalized.includes(word));
}
