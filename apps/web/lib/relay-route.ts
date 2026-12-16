
export const readBody = async (req: Request) => (await req.json().catch(() => null)) as Record<string, unknown> | null;
