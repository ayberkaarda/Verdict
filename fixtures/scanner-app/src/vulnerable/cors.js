import cors from 'cors';

export const middleware = () => cors({ origin: '*', credentials: true });

export function setCors(response) {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Credentials', 'true');
}
