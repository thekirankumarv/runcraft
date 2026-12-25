const WILDCARDS = new Set(['*', '0.0.0.0', '::'])

export function urlHost(address?: string) {
  const plain = (address ?? '').replace(/%.*$/, '').replace(/^\[|\]$/g, '')
  if (!plain || WILDCARDS.has(plain)) return 'localhost'
  return plain.includes(':') ? `[${plain}]` : plain
}

export const baseUrl = (host: string | undefined, port: number | string) => `http://${urlHost(host)}:${port}`
