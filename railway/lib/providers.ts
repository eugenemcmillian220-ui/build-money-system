export const PROVIDERS = {
  ollama: {
    baseUrl:
      process.env.OLLAMA_BASE_URL ??
      'https://ollama.com/v1',
  },
} as const;
