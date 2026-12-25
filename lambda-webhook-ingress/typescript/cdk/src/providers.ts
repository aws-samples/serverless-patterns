export const PROVIDERS = {
  stripe: { rateLimit: 100, burstLimit: 200, maxConcurrency: 5 },
  github: { rateLimit: 25, burstLimit: 50, maxConcurrency: 2 }
};

export type Provider = keyof typeof PROVIDERS;

export const PROVIDER_NAMES = Object.keys(PROVIDERS).filter((name): name is Provider => name in PROVIDERS);

export const label = (provider: Provider): string => provider.charAt(0).toUpperCase() + provider.slice(1);

export const envName = (provider: Provider, suffix: string): string => `${provider.toUpperCase()}_${suffix}`;
