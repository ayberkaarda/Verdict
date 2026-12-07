export const restricted = () => cors({ origin: 'https://example.test', credentials: true });
export const publicAccess = () => cors({ origin: '*', credentials: false });
