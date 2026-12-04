import { APP_NAME } from './app-info';

export function App() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-neutral-950 text-neutral-100">
      <h1 className="text-4xl font-semibold tracking-tight">{APP_NAME}</h1>
    </main>
  );
}
