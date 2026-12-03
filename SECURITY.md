# Security policy

Fleetmind controls agents that can run code on your machines, so security reports matter.

## Reporting

Use GitHub's private vulnerability reporting for this repository (Security tab, "Report a vulnerability"). Do not open public issues for vulnerabilities. Expect an acknowledgement within 7 days.

## Supported versions

Early stage: only the latest commit on `main`.

## Handling secrets

Never commit credentials. Pass them through environment variables or the encrypted vault. If you leaked one, rotate it first, then tell us. CI and the pre-commit hook run gitleaks.

## Design

The threat model, the controls as built and their known limits are in [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md).
