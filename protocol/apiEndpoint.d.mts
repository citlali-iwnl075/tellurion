export type CustomId = `custom-${string}`;
export function customId(id: unknown): id is CustomId;
export function validKey(value: unknown): value is string;
export function apiEndpoint(input: unknown): { baseUrl: string; local: boolean } | undefined;
