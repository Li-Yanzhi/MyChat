# Azure Deployment Plan — MyChat CD

Status: Ready for Validation

## 1. Project overview

Modify the existing GitHub Actions workflow to deliver the embedded web UI, server and desktop downloads together. Only `main` pushes and manual runs on `main` can release; pull requests run CI only.

## 2. Requirements

Production, small single-instance deployment. Use the existing Linux x64 App Service in its existing region and the subscription set by `AZURE_SUBSCRIPTION_ID` in the protected `production` GitHub environment. No new hosting costs; GitHub-hosted runner minutes and artifact storage may be billed.

## 3. Components

| Component | Build | Output |
| --- | --- | --- |
| Rust server and embedded web/admin clients | Linux, `scripts/build-server.sh` | `mychat` |
| Windows x64 | .NET Framework 4.8, Swift icon generator, `scripts/build-windows.sh` | EXE, ZIP, EXE update signature |
| macOS arm64 | Swift, `scripts/build-mac.sh` | DMG, ZIP, ZIP update signature |

## 4. Recipe

Azure CLI and GitHub OIDC for code-only delivery. No credential-based publish profile. One ZIP per release with the tested server, startup script, four downloads, two update signatures and SHA-256 list. Reuse the publisher's existing update key. No Apple notarization or Windows Authenticode signing is implied.

## 5. Architecture and safety

CI → macOS runner building both clients → serialized production deployment → HTTPS verification. Use App Service run-from-package and a preconfigured startup command. Require the existing persistent data directory outside the code package. Preserve the host, port and snapshot configuration, keep a single writer, and require a tested backup before initial cutover. Restrict OIDC to the production environment and the target app. Verify the release at the custom domain using server and client versions, pages and exact package checksums.

## 6. Provisioning limits

New resources: zero. Existing app and plan only; no region, quota, SKU, identity or scaling changes. No live subscription queries or operations in this task.

## 7. Execution checklist

- [x] Check repository build and signing contracts.
- [x] Implement release workflow, package preparation and verification.
- [x] Document operator prerequisites, first cutover and recovery in [README](../README.md#github-actions-持续部署azure-linux-app-service).
- [x] Check workflow syntax and exercise packaging and failure paths locally. `actionlint`, Linux `bash -n`, test-key packaging and simulated Azure/GitHub/HTTPS checks passed. Tampered packages, a stale commit, mismatched domain and unsafe data paths were rejected.
- [ ] All validation checks pass (AZCLI):
  - [x] Local CLI and packaging checks. Node 22 is used only for building and testing; the deployed runtime is a standalone Rust executable. There is no Bicep template to compile, validate or preview.
  - [x] Docker build: not applicable to ZIP deployment.
  - [ ] Live Azure identity, policy and target checks: deferred to the operator and the protected workflow. No access to a subscription was requested.
- [ ] Live deployment and post-release checks by the configured workflow (outside this preparation task).
