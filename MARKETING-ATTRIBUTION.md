# Lead source, market and platform: one set of rules

**Marketing Performance** and **Lead Sources** both use `netlify/functions/_shared/market-attribution.mjs`, so the two dashboards agree:

- **Real source** (`realChannel`) checks, in order:
  1. HubSpot's Original Source, unless it's Offline or Direct
  2. the quiz or application's own first-visit record (the `pd_first_*` contact properties)
  3. the Offline drill-down recovery

  It's the same `realSource()` that Lead Sources has always used.
- **Platform** (`platformOf`) applies to Paid Social and Paid Search only. It's Meta, TikTok, Google Ads, Microsoft Ads, LinkedIn or Other, worked out from the first visit's source text.
- **Market** (`marketOf`) is the country the lead told us (`country`), else where they browsed from (`ip_country`), else **Unknown**. About 58% of PD contacts created since June 2026 have one or the other. Both dashboards show the known share next to the figures.

## Marketing Performance

- **Source funnel and cost per outcome**, by source:
  - Columns: sessions → leads → applications → opportunities → sales, plus lead-to-sale conversion and cost per lead, application, opportunity and sale.
  - **Real source** is the default. A switch shows HubSpot's Original Source instead, for comparison.
  - Sessions are HubSpot's tracked website visits by channel, so they're the same in both views.
- **Applications** means submitted applications (Jotform and pd-apply), counted once per person per month and attributed through the applicant's contact. It's a new KPI tile and a column throughout.
- **Paid platforms**: Meta, TikTok, Google Ads and so on, each with its own spend, leads, applications, opportunities, sales and cost.
- **Markets**: leads, applications, opportunities and sales by country, with conversion rates. There's no cost column, because spend isn't recorded by country.
- **Spend missing**: a note above the cards when a paid platform brought leads, or had spend in other months, but has no spend entered for a month.
- **Ad spend** is entered per platform for the paid channels (`Paid Social · Meta`, `Paid Social · TikTok`, `Paid Search · Google Ads`, `Paid Search · Microsoft Ads`) and rolls up into the channel. Older unsplit `Paid Social` and `Paid Search` figures still count toward the channel total, and still appear as columns for ranges that have them.

`sales-funnel-data` returns `bySource.real`, `bySource.market` and `bySource.platform`, each in the same shape as `bySource.hubspot`. It also returns `applicationsTotal`, plus `applications` in each `bySource` view.

## Lead Sources

- A **Markets** card: leads, quiz, applied, complete and fee paid by country. Click a market to filter the campaign table and the lead list.
- Each lead shows its market, and its platform if it came from a paid channel. Both are in the CSV too.

Tests: `npm run test:market`, and `test/marketing-performance.smoke.mjs` (browser).
