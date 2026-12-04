export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json([{ id: 1, name: 'Mug' }, { id: 2, name: 'Poster' }]);
}
