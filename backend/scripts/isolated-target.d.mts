export function verifiedIsolatedTarget(): Promise<{
  connectionString: string; project: string; branch: string; endpoint: string; expires: string; verifiedAt: string;
}>;
