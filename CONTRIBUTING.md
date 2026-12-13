# Contributing to AgentKey

Thanks for your interest in contributing to AgentKey. We welcome bug reports, feature suggestions, and pull requests.

## Getting started

1. Fork the repository
2. Clone your fork and set up the dev environment:

```bash
cd app
cp .env.example .env.local
# Fill in ENCRYPTION_KEY_V2 and Turnstile keys
npm install
npm run db:migrate:local
npm run dev
```

3. Create a branch for your change: `git checkout -b my-change`
4. Make your changes, test locally
5. Open a pull request against `main`

## What to contribute

Good first contributions:

- **Bug fixes** with a clear reproduction
- **Documentation improvements** — typos, unclear instructions, missing context
- **Integration examples** — snippets for agent frameworks (LangChain, CrewAI, AutoGPT, etc.)
- **UI improvements** — accessibility, responsiveness, dark mode refinements

Bigger contributions (please open an issue first to discuss):

- New API endpoints or schema changes
- New authentication methods
- Changes to the encryption or credential handling logic

## Guidelines

- Keep PRs focused — one change per PR
- Follow the existing code style (TypeScript, Tailwind, Drizzle ORM)
- Don't add dependencies without justification
- Security-sensitive changes (crypto, auth, credential handling) require extra review

## Cryptography

Prefer reviewed implementations of standardized post-quantum algorithms or established hybrid protocols when choosing libraries, providers and defaults. Give long-lived encrypted data and key exchange priority. Use AES-256-GCM for vault records. For new [recovery archives](RECOVERY.md), use age's hybrid ML-KEM-768 + X25519 recipient and verify the resulting file.

Check what the deployed system actually negotiates or writes. Keep legacy decryption available for recovery, test migration and restore, and avoid silent downgrades. Where compatibility requires a classical algorithm, document the reason and what would allow migration. Revisit passkey and TLS signature support as clients and providers adopt post-quantum standards.

## Security issues

If you discover a security vulnerability, **do not open a public issue**. Instead, email security@agentkey.dev. See our [responsible disclosure policy](https://agentkey.dev/security) for details.

## License

By contributing, you agree that your contributions will be licensed under the same [MIT license](LICENSE.md) that covers the project.
