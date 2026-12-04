export const dynamic = 'force-dynamic';

export function GET() {
  // FIXED=1 repairs the seeded next-server-error-orders defect (second-run history diff).
  if (process.env.FIXED === '1') return Response.json([{ id: 1, total: 23 }]);
  return Response.json({ error: 'orders backend unavailable' }, { status: 500 });
}
