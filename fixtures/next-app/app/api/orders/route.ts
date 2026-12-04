export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json({ error: 'orders backend unavailable' }, { status: 500 });
}
