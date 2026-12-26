# Updating community plugins

Open **Plugins → Installed**. When there are community plugins installed through ABot, opening Installed checks the public Marketplace catalog. A successful check is cached for 24 hours. **Check for updates** refreshes it immediately. ABot compares the public catalog locally without sending your installed plugin list, settings or secrets. Automatic checks never install code.

A Marketplace match requires the same GitHub repository, folder and plugin ID. **Update available** means the listing points to a different commit and a higher numeric major.minor.patch version. For other version formats, ABot shows the Marketplace revision for review. A missing listing is inconclusive because the public catalog can be limited.

1. Choose **Review update**. For a direct GitHub installation, use **Review revision** to choose a branch, tag or commit in the original repository. You can also change the proposed revision in the review dialog.
2. Compare the installed and proposed versions and commit hashes. Review changes to tools, permissions, settings and credentials. This step checks package contents without executing the plugin. Cancel to keep the current version.
3. Choose **Update** only if you trust the code and approve the listed changes. ABot fetches the exact reviewed commit and verifies its digest. A new tool can become available under your existing selection rules.
4. Wait for activation. ABot applies the saved configuration to the Runtime environments while idle. If the new version fails to load, ABot restores the previous package before restarting the previous environments.

Updating preserves plugin enablement, disabled tools, compatible settings, secret references and each environment's data directory. A missing required credential or incompatible saved value blocks the switch. Correct it in Plugins or supply the required environment variable to the Runtime, then review again. Preserve any local modifications separately before restoring an edited installation.

Only packages with a valid ABot installation receipt can be updated this way. Bundled tools are updated with the Runtime. Package rollback cannot reverse external actions or data migrations performed by third-party code.
