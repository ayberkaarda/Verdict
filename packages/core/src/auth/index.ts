export {
  bootstrapAuth,
  filterStorageState,
  LoginSpecFileSchema,
  loginSpecFromTestSpec,
  resolveLocator,
  resolveLoginSpec,
  withoutCredentialValues,
  type AuthBootstrapResult,
  type BootstrapAuthOptions,
  type LoginSpec,
  type LoginSpecInput,
  type StorageState,
} from './bootstrap.js';
export {
  TEST_CREDENTIALS_SECRET,
  TestCredentialStore,
  type CredentialSecretSink,
  type TestCredentials,
  type TestCredentialSource,
  type TestCredentialsState,
} from './credentials.js';
