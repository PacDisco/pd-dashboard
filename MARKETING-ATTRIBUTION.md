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

- **Export report**:
  - **Page 1:** the overall headline and the months.
  - **Page 2:** a **By source** summary table: sessions, leads, opportunities, sales and lead-to-sale conversion for each source, most sales first.
  - **Then one page per source** that had leads, opportunities or sales, with the same four headline tiles and monthly table as page 1.
  - When a comparison period is on, every page shows this period, prior and change.
  - The report always uses the **real source**, whatever the on-screen switch shows.
  - Offline Sources and AI Referrals show "n/a" for sessions, because HubSpot doesn't attribute visits to them.

`sales-funnel-data` returns `bySource.real`, `bySource.market` and `bySource.platform`, each in the same shape as `bySource.hubspot`. It also returns `applicationsTotal`, plus `applications` in each `bySource` view.

## Lead Sources

- **From lead to sale.** The Channel funnel, Markets and Campaigns tables all run leads → quiz → applied → complete → fee paid → **opportunities → sales**, plus lead-to-sale conversion. There's also a Sales KPI tile.
  - A lead's opportunity or sale is a HubSpot deal where they're the **Student** contact (or the only contact on the deal). Stages and exclusions are the same as Marketing Performance: an opportunity is a deal that entered an application-fee stage, and a sale is one that reached Deposit Paid, or Closed Won without Deposit Paid.
  - Opportunities include sales, so each column is a subset of the one before it.
  - It's checked **up to today**, whatever the date range. A lead from March who paid a deposit in November counts as a sale for March's leads. So recent ranges show few sales because those leads haven't had time to buy yet. Judge short ranges on fee paid and quarters on sales.
  - This is why the numbers differ from Marketing Performance, which counts each sale in the month it happened.
  - Campaigns with sales are listed first, so you can see which ads produced enrolments, not just leads.
  - If HubSpot's deal lookup fails, the page still loads and shows a warning that the opportunity and sale columns are empty.
- A **Markets** card: the same funnel by country. Click a market to filter the campaign table and the lead list.
- Each lead shows its market, its platform if it came from a paid channel, and its deal (Sale or Opportunity, the program, and the date). All of these are in the CSV too.

Tests: `npm run test:market` (includes `test/lead-sources-deals.test.mjs`), and `test/marketing-performance.smoke.mjs` (browser).
