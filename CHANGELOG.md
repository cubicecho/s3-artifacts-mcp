# [5.3.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v5.2.0...v5.3.0) (2026-12-24)

### Bug Fixes

* **server:** log a bucket whose stored secret cannot be decrypted ([c6d400e](https://github.com/cubicecho/s3-artifacts-mcp/commit/c6d400ea17745ec4928c92ba01136f0057acf7a7))
* **server:** mount the artifact failure handler on its own ([ec95545](https://github.com/cubicecho/s3-artifacts-mcp/commit/ec95545b2985170c8a963d1cb95c36467b9b14dc))

### Features

* **app:** edit the artifact CDN list in Settings → General ([8d23277](https://github.com/cubicecho/s3-artifacts-mcp/commit/8d23277397e3efb2be279c6abddefe5922811ec8))
* **server:** keep the artifact policy on an unexpected failure ([1765818](https://github.com/cubicecho/s3-artifacts-mcp/commit/1765818369b3a3215913fed255762be8d6c51083))
* **server:** let the owner list the CDNs artifact pages may use ([37aea4c](https://github.com/cubicecho/s3-artifacts-mcp/commit/37aea4c9c8b59e3316a3cd7f4e29e2cbe9386ebd))
* **server:** sandbox artifact pages so they can run scripts ([c3f3538](https://github.com/cubicecho/s3-artifacts-mcp/commit/c3f35385a2fefff19b174dcfaece3cd978d1f634))
* **server:** serve documents at a permanent /a/:id link ([11c4295](https://github.com/cubicecho/s3-artifacts-mcp/commit/11c4295189f43c7784c24284a7b652bca9d0cce7))

# [5.2.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v5.1.0...v5.2.0) (2026-12-23)

### Features

* **db:** give every document a version 1 ([4ea197f](https://github.com/cubicecho/s3-artifacts-mcp/commit/4ea197f755769183ad4624967104213bd45cb1d7))
* **documents:** make re-key, delete, move and link state cover versions ([e89a559](https://github.com/cubicecho/s3-artifacts-mcp/commit/e89a5595a1b2a30f8c7107924789421487fc95a3))
* **documents:** make version 1 with every upload and scan ([438b972](https://github.com/cubicecho/s3-artifacts-mcp/commit/438b9728be572a3fb307db50641cf5b14a966a79))

# [5.1.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v5.0.0...v5.1.0) (2026-12-23)

### Features

* **server:** serve artifact paths only on their own host ([0d37230](https://github.com/cubicecho/s3-artifacts-mcp/commit/0d37230a0277cffbb0bff91154e1a65f4e9ad6f5))

# [5.0.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v4.1.0...v5.0.0) (2026-12-10)

### Documentation

* **readme:** note the MCP parameter rename in the upgrade guide ([fa93836](https://github.com/cubicecho/s3-artifacts-mcp/commit/fa93836ae0ff21da39d7f1360c3bfc3d88fe637e))

### BREAKING CHANGES

* **readme:** complete_upload takes id (was documentId), and
  create_upload answers id (was documentId). Agents that call
  complete_upload with documentId must send id instead; the schema error
  names it, and clients re-list tools on every connect.

# [4.1.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v4.0.0...v4.1.0) (2026-12-05)

### Bug Fixes

* **server:** log an unreadable static file through console.error at the time ([ff26ed8](https://github.com/cubicecho/s3-artifacts-mcp/commit/ff26ed80313c7cbd540db7f3cb8daae3e0f657ea))

### Features

* **mcp:** serve the bucket endpoints on mcp-host, for both protocol eras ([ee06a59](https://github.com/cubicecho/s3-artifacts-mcp/commit/ee06a598eba255fa961a35c6300a506edf4890cd))

# [4.0.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v3.0.0...v4.0.0) (2026-12-01)

* feat!: set up and sign in from the app ([1976b8c](https://github.com/cubicecho/s3-artifacts-mcp/commit/1976b8cb28f8d0f2a5b577070ddac8abe9c1916b))

### BREAKING CHANGES

* SECURE_LOCAL_NET and EXPOSE_MAGIC_LINK are no longer read, and
  sign-in links are no longer logged. Before signing out, pair an OIDC provider,
  set SMTP_URL, or use `node server/src/recover.ts`. The quickstart compose file
  requires SETUP_CODE. The GraphQL fields for the old sign-in modes are removed.

# [3.0.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v2.2.1...v3.0.0) (2026-12-01)

* feat!: require Postgres 18 ([aa721d6](https://github.com/cubicecho/s3-artifacts-mcp/commit/aa721d63f7fbd312289194e8cd44fbd64b7d2980))

### BREAKING CHANGES

* Postgres 18 or later is required. 18 cannot read a 17
  database's files, so an existing instance has to dump and restore once. Follow
  "Upgrading to 3.0.0" in the README before starting this release.

## [2.2.1](https://github.com/cubicecho/s3-artifacts-mcp/compare/v2.2.0...v2.2.1) (2026-12-01)

### Bug Fixes

* answer missing and unreadable static files correctly ([43733a1](https://github.com/cubicecho/s3-artifacts-mcp/commit/43733a10b1a4920296b31642215f442e657aa77f)), closes [#20](https://github.com/cubicecho/s3-artifacts-mcp/issues/20) [#21](https://github.com/cubicecho/s3-artifacts-mcp/issues/21)

# [2.2.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v2.1.2...v2.2.0) (2026-12-01)

### Features

* move documents between buckets ([5086200](https://github.com/cubicecho/s3-artifacts-mcp/commit/5086200183eafcb69991871bde06ac9e429a15f2)), closes [#11](https://github.com/cubicecho/s3-artifacts-mcp/issues/11)

## [2.1.2](https://github.com/cubicecho/s3-artifacts-mcp/compare/v2.1.1...v2.1.2) (2026-11-30)

### Bug Fixes

* **deps:** update drizzle-graphql to 19 ([084d81c](https://github.com/cubicecho/s3-artifacts-mcp/commit/084d81c1c9e06bdd63ac33f36245937b1b7a8a75))

## [2.1.1](https://github.com/cubicecho/s3-artifacts-mcp/compare/v2.1.0...v2.1.1) (2026-11-30)

### Bug Fixes

* **deps:** take the in-range dependency updates ([ad42fbb](https://github.com/cubicecho/s3-artifacts-mcp/commit/ad42fbbc3d0227499eb20ac188039c4e33231dfb))

# [2.1.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v2.0.0...v2.1.0) (2026-11-30)

### Features

* limit API keys to chosen buckets ([d09aea8](https://github.com/cubicecho/s3-artifacts-mcp/commit/d09aea819d08879fa6a12445c34cd5873b74746e))

# [2.0.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v1.6.0...v2.0.0) (2026-11-30)

* feat(sso)!: drop the oidc_settings table and its boot move ([95531a4](https://github.com/cubicecho/s3-artifacts-mcp/commit/95531a4d08c17ee579c091a169ff6c85301cdb28))

### BREAKING CHANGES

* an instance upgrading from before 1.6.0 with a paired
  OIDC provider must start 1.6.0 once first, or the pairing is lost and the
  owner signs in by magic link and pairs again from Settings -> Auth.

# [1.6.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v1.5.0...v1.6.0) (2026-11-29)

### Bug Fixes

* **auth:** name OIDC accounts from preferred_username again ([9934129](https://github.com/cubicecho/s3-artifacts-mcp/commit/9934129fbaa19217e622e78eb2bdf0598625f0a3))

### Features

* **db:** an sso_providers table for paired OIDC providers ([82bdfde](https://github.com/cubicecho/s3-artifacts-mcp/commit/82bdfde9e5d5984de0cfa18f52675d827e077cfb))
* pair several OIDC providers, and only in a setup window on a new instance ([243773d](https://github.com/cubicecho/s3-artifacts-mcp/commit/243773d77bd5de2eaace5c0c2f40cfebac7acfe9))
* sign in through providers kept by the OIDC pairing plugin ([a00f77e](https://github.com/cubicecho/s3-artifacts-mcp/commit/a00f77e805308e5b28297b74aa849f6c8032d215))

# [1.5.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v1.4.0...v1.5.0) (2026-11-20)

### Bug Fixes

* **docker:** leave the dev tools out of the runtime image ([933e24a](https://github.com/cubicecho/s3-artifacts-mcp/commit/933e24a90a5bb19d647d4c9156fd61eecf561e71))

### Features

* **compose:** pin the quickstart's image and name its address behind a proxy ([a0a2741](https://github.com/cubicecho/s3-artifacts-mcp/commit/a0a2741b5cb7b98f098bc13411406b6a797907bf))

# [1.4.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v1.3.0...v1.4.0) (2026-11-20)

### Bug Fixes

* **mcp:** list_tags names no tag used only in another bucket ([cb338b6](https://github.com/cubicecho/s3-artifacts-mcp/commit/cb338b60cc43495a8167668eb0f3f100f8664c59))
* **mcp:** name list_tags in a read-only bucket's instructions ([de786e3](https://github.com/cubicecho/s3-artifacts-mcp/commit/de786e3e46bb0ec5167946b95300a6531d88945b))

### Features

* **app:** tags in the documents list, its filters, and tagging in bulk ([e4baf3c](https://github.com/cubicecho/s3-artifacts-mcp/commit/e4baf3cf726ab531d4d1f62ad586ad64b4f7f1c0))
* **app:** the Tags page, and a tag picker on the document page ([838044b](https://github.com/cubicecho/s3-artifacts-mcp/commit/838044b5c083c828ffe59419b16b96730e2b0b1c))
* **mcp:** list_tags, tag_document, and tags on the upload tools ([a264e7b](https://github.com/cubicecho/s3-artifacts-mcp/commit/a264e7b70c0df8486cec893908cb51f0f21458fd))
* **server:** the owner's tags, and tagging documents ([c9e190f](https://github.com/cubicecho/s3-artifacts-mcp/commit/c9e190f71a7c7ecdfef6d4f2a44f2fb4747cf9e7))

# [1.3.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v1.2.0...v1.3.0) (2026-11-20)

### Features

* **app:** Settings → MCP, per bucket ([29beafc](https://github.com/cubicecho/s3-artifacts-mcp/commit/29beafc8133d85881d37f0a8e5790cf7f433c503))
* **server:** an MCP endpoint per bucket ([481b084](https://github.com/cubicecho/s3-artifacts-mcp/commit/481b084ff059353c8ca63bc71a606df0f78e1b91))

# [1.2.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v1.1.0...v1.2.0) (2026-11-20)

### Bug Fixes

* **server:** undo a re-key whose old object the bucket will not delete ([505205a](https://github.com/cubicecho/s3-artifacts-mcp/commit/505205acd65298fc414b9d3ee3f8419fe43feb65))

### Features

* **app:** share links, their lists, and Settings → General ([d09b12f](https://github.com/cubicecho/s3-artifacts-mcp/commit/d09b12f4f1a5762e20928d8b2b93293d31e39e17))
* **server:** share links, re-keying and app settings ([021adec](https://github.com/cubicecho/s3-artifacts-mcp/commit/021adec850e062d75c6986160ee288d41196b8cc))

# [1.1.0](https://github.com/cubicecho/s3-artifacts-mcp/compare/v1.0.0...v1.1.0) (2026-11-20)

### Features

* add buckets on any S3-compatible provider, managed in settings ([5d75d73](https://github.com/cubicecho/s3-artifacts-mcp/commit/5d75d7363da75858e9e12410744bb1bea71c6273))
* **app:** re-enter a bucket's secret on its own, through setBucketSecret ([136825a](https://github.com/cubicecho/s3-artifacts-mcp/commit/136825a9bce38132213dc7261d84380af803dd37))
* **app:** scan buckets from settings and the documents page ([3b1cffc](https://github.com/cubicecho/s3-artifacts-mcp/commit/3b1cffc4cafe7f619dd2c883e133e566f37312dc))
* **app:** upload, browse and preview documents ([d9bcee1](https://github.com/cubicecho/s3-artifacts-mcp/commit/d9bcee1ec6e37939d390ce62dbe1dbf26715fb3e))
* drop the default bucket ([23e4136](https://github.com/cubicecho/s3-artifacts-mcp/commit/23e4136ae08f3e47289b2362aad96e216919aebd))
* **server:** scan a bucket for the files already in it ([dbf635f](https://github.com/cubicecho/s3-artifacts-mcp/commit/dbf635f68c8c3b9d6bd80f74297403d149bc0811))
* **server:** store documents in buckets, streamed through the server ([42e9331](https://github.com/cubicecho/s3-artifacts-mcp/commit/42e93319c3d4815727fa55b55ff67c7529eff3fa))

# 1.0.0 (2026-11-20)

### Features

* scaffold from engrafo with sign-in, sso pairing and api keys ([af71628](https://github.com/cubicecho/s3-artifacts-mcp/commit/af716280b1195bb8ef878203765a57344c7b4b94))
