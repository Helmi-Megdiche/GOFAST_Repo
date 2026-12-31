import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import type { Db } from "../db/index.ts";
import { PartnerKeys, ShopifyTokens } from "../http/session.ts";
import type { OrdersService } from "../orders/orders.service.ts";
import type { PricingService } from "../pricing/pricing.service.ts";
import { ShopifyTokenResolver } from "./shopify/auth.ts";
import { ShopifyController, ShopifySecret } from "./shopify/controller.ts";
import { ShopifyRepo } from "./shopify/repo.ts";
import { ShopifyService } from "./shopify/service.ts";
import { orderServices } from "../orders/wiring.ts";
import { PROVISIONAL } from "../provisional.ts";
import { CodBalanceController } from "./cod-balance.controller.ts";
import { CodBalanceRepo } from "./cod-balance.repo.ts";
import { CodBalanceService } from "./cod-balance.service.ts";
import { CodPayoutsController } from "./cod-payouts.controller.ts";
import { CodPayoutsRepo } from "./cod-payouts.repo.ts";
import { CodPayoutsService } from "./cod-payouts.service.ts";
import { CompaniesController } from "./companies.controller.ts";
import { CompaniesRepo } from "./companies.repo.ts";
import { CompaniesService } from "./companies.service.ts";
import { ContractsController } from "./contracts.controller.ts";
import { ContractsRepo } from "./contracts.repo.ts";
import { ContractsService } from "./contracts.service.ts";
import { CreditController } from "./credit.controller.ts";
import { CreditRepo } from "./credit.repo.ts";
import { CreditService } from "./credit.service.ts";
import { MerchantHomeController } from "./home.controller.ts";
import { MerchantHomeRepo } from "./home.repo.ts";
import { MerchantHomeService } from "./home.service.ts";
import { ReturnsAnalysisController } from "./returns.controller.ts";
import { ReturnsAnalysisRepo } from "./returns.repo.ts";
import { ReturnsAnalysisService } from "./returns.service.ts";
import { OrderImportsController } from "./import/imports.controller.ts";
import { OrderImportsRepo } from "./import/imports.repo.ts";
import { OrderImportsService } from "./import/imports.service.ts";
import { LabelsController } from "./labels/labels.controller.ts";
import { LabelsRepo } from "./labels/labels.repo.ts";
import { LabelsService } from "./labels/labels.service.ts";
import { PriceListsController } from "../price-lists/price-lists.controller.ts";
import { PriceListsRepo } from "../price-lists/price-lists.repo.ts";
import { PriceListsService } from "../price-lists/price-lists.service.ts";
import { PromoCodesController } from "../promo-codes/promo-codes.controller.ts";
import { PromoCodesRepo } from "../promo-codes/promo-codes.repo.ts";
import { PromoCodesService } from "../promo-codes/promo-codes.service.ts";
import { SettingsController } from "../settings/settings.controller.ts";
import { SettingsRepo } from "../settings/settings.repo.ts";
import { SettingsService } from "../settings/settings.service.ts";
import { ApiKeysController } from "./partner/api-keys.controller.ts";
import { ApiKeysRepo } from "./partner/api-keys.repo.ts";
import { ApiKeysService } from "./partner/api-keys.service.ts";
import { ApiKeyResolver } from "./partner/partner-keys.ts";
import { PartnerOrdersController } from "./partner/partner-orders.controller.ts";
import { PartnerOrdersRepo } from "./partner/partner-orders.repo.ts";
import { PartnerOrdersService } from "./partner/partner-orders.service.ts";
import { PartnerWebhooksController, WebhooksController } from "./webhooks/webhooks.controller.ts";
import { WebhooksRepo } from "./webhooks/webhooks.repo.ts";
import { WebhooksService } from "./webhooks/webhooks.service.ts";
import { MerchantQuotesController } from "./quotes/quotes.controller.ts";
import { MerchantQuotesRepo } from "./quotes/quotes.repo.ts";
import { MerchantQuotesService } from "./quotes/quotes.service.ts";
import { TeamController } from "./team.controller.ts";
import { TeamRepo } from "./team.repo.ts";
import { TeamService } from "./team.service.ts";
import { CompanyMoneyRepo } from "./company-money.ts";

/** The orders of a merchant's software (PRO-07), also those of the Shopify app (PRO-08), here and in the worker. */
export function partnerOrdersService(deps: {
  db: Db;
  orders: OrdersService;
  pricing: PricingService;
  webUrl?: string;
  now?: () => Date;
}): PartnerOrdersService {
  const partnerOrders = new PartnerOrdersRepo(deps.db);
  const keys = new ApiKeysRepo(deps.db);
  return new PartnerOrdersService({
    senders: new OrderImportsRepo(deps.db),
    orders: deps.orders,
    pricing: deps.pricing,
    tests: partnerOrders,
    contractApproved: (actor) => keys.contractApproved(actor),
    announced: (actor, ids) => partnerOrders.announced(actor, ids),
    webUrl: deps.webUrl,
    now: deps.now,
  });
}

/**
 * The merchants of the HTTP app: the contracts (MER1, R104), the outstanding balance (MER3, PRO-05, R211), the weekly COD payouts
 * (MER4, FIN-08), the order import (MER5, PRO-02), the team and the pickup points (MER6, PRO-01, PRO-03), the
 * companies and the COD balance as staff read them (MER9, BO-10, FIN-08), the parcel labels (MER8, PRO-06),
 * the price grids (ADM2, GES-01), the promo codes (CMD-10), the merchant quotes (GES-10),
 * the merchant home (MER7, P01).
 */
export function merchantsOptions(deps: {
  db: Db;
  /** The sessions of a removed member end here, and the invites of a company are counted here. */
  redis: Redis;
  now?: () => Date;
  /** PRO-07: the public origin of the site, for the `tracking_url` of a partner order. */
  webUrl?: string;
  /** XA4: WEBHOOK_SECRET_KEY, which seals the secrets; without it no webhook is created (503). */
  webhookSecretKey?: Buffer;
  /** XC8 (PRO-08): the Shopify app; without it its routes answer 503. */
  shopify?: { clientId: string; clientSecret: string };
  /**
   * MER5: the import creates orders like createOrder, so it needs what they need; without it its two routes are not mounted, nor the
   * partner routes (PRO-07), which create orders too and count their keys in this Redis.
   */
  imports?: { redis: Redis; authSecret: string; newTrackingNumber?: () => string };
}): Pick<AppOptions, "controllers" | "providers"> {
  const imports = deps.imports
    ? (() => {
        const { service, pricing } = orderServices({
          db: deps.db,
          now: deps.now,
          ...deps.imports,
        });
        const keys = new Keys(deps.imports!.authSecret);
        const limiter = new RateLimiter(deps.imports!.redis);
        const { limit, windowMs } = PROVISIONAL.orderImportsPerUser;
        const port = new OrderImportsRepo(deps.db);
        const importsService = new OrderImportsService({
          port,
          // Review S2: per merchant user; the key is a keyed hash of the user id (RV-18).
          limit: (actor) =>
            limiter.hit(
              `rl:order-import:${keys.mac("order-import", actor.userId)}`,
              limit,
              windowMs,
            ),
          orders: service,
          pricing,
          now: deps.now,
        });
        const partner = partnerOrdersService({ ...deps, orders: service, pricing });
        const app = deps.shopify;
        const shopify = {
          service: new ShopifyService({
            repo: new ShopifyRepo(deps.db),
            partner,
            pricing,
            limiter,
            keys,
            now: deps.now,
          }),
          tokens: new ShopifyTokenResolver({ app, limiter, keys, now: deps.now }),
          secret: new ShopifySecret(app?.clientSecret ?? null),
        };
        const partnerKeys = new ApiKeyResolver({
          port: new ApiKeysRepo(deps.db),
          limiter,
          keys,
          now: deps.now,
        });
        return { service: importsService, partner, partnerKeys, shopify };
      })()
    : null;
  return {
    controllers: [
      ContractsController,
      PriceListsController,
      PromoCodesController,
      MerchantQuotesController,
      SettingsController,
      TeamController,
      CreditController,
      LabelsController,
      CodPayoutsController,
      CodBalanceController,
      CompaniesController,
      MerchantHomeController,
      ReturnsAnalysisController,
      ApiKeysController,
      WebhooksController,
      ...(imports
        ? [
            OrderImportsController,
            PartnerOrdersController,
            PartnerWebhooksController,
            ShopifyController,
          ]
        : []),
    ],
    providers: [
      {
        provide: CompaniesService,
        useValue: new CompaniesService({
          port: new CompaniesRepo(deps.db),
          admins: new CompanyMoneyRepo(deps.db),
        }),
      },
      {
        provide: CodBalanceService,
        useValue: new CodBalanceService({ port: new CodBalanceRepo(deps.db), now: deps.now }),
      },
      {
        provide: CodPayoutsService,
        useValue: new CodPayoutsService({
          port: new CodPayoutsRepo(deps.db),
          money: new CompanyMoneyRepo(deps.db),
          now: deps.now,
        }),
      },
      {
        provide: ContractsService,
        useValue: new ContractsService({
          port: new ContractsRepo(deps.db),
          admins: new CompanyMoneyRepo(deps.db),
          now: deps.now,
        }),
      },
      {
        provide: PriceListsService,
        useValue: new PriceListsService({ port: new PriceListsRepo(deps.db), now: deps.now }),
      },
      {
        provide: MerchantQuotesService,
        useValue: new MerchantQuotesService({
          port: new MerchantQuotesRepo(deps.db),
          now: deps.now,
        }),
      },
      {
        provide: PromoCodesService,
        useValue: new PromoCodesService({ port: new PromoCodesRepo(deps.db), now: deps.now }),
      },
      {
        provide: SettingsService,
        useValue: new SettingsService({ port: new SettingsRepo(deps.db), now: deps.now }),
      },
      {
        provide: TeamService,
        useValue: new TeamService({
          port: new TeamRepo(deps.db),
          admins: new CompanyMoneyRepo(deps.db),
          sessions: new SessionStore(deps.redis),
          // A company id is not personal data, so the key needs no hash (RV-18).
          inviteLimit: (actor, at) => {
            const { limit, windowMs } = PROVISIONAL.teamInvitesPerCompany;
            return new RateLimiter(deps.redis).slide(
              `rl:team-invite:${actor.accountId}`,
              limit,
              windowMs,
              at.getTime(),
            );
          },
          // SEC2: a phone is personal data, so its key needs the secret (RV-18). Without the secret no invitation SMS leaves.
          smsLimit: async (phone, at) => {
            if (!deps.imports) return false;
            const { limit, windowMs } = PROVISIONAL.teamInvitationSmsPerPhone;
            const key = new Keys(deps.imports.authSecret).mac("team-invite-sms", phone);
            return (
              await new RateLimiter(deps.redis).slide(
                `rl:team-invite-sms:${key}`,
                limit,
                windowMs,
                at.getTime(),
              )
            ).allowed;
          },
          now: deps.now,
        }),
      },
      {
        provide: CreditService,
        useValue: new CreditService({
          port: new CreditRepo(deps.db),
          money: new CompanyMoneyRepo(deps.db),
          now: deps.now,
        }),
      },
      { provide: LabelsService, useValue: new LabelsService({ port: new LabelsRepo(deps.db) }) },
      {
        provide: MerchantHomeService,
        useValue: new MerchantHomeService({
          port: new MerchantHomeRepo(deps.db),
          money: new CompanyMoneyRepo(deps.db),
          now: deps.now,
        }),
      },
      {
        provide: ReturnsAnalysisService,
        useValue: new ReturnsAnalysisService({
          port: new ReturnsAnalysisRepo(deps.db),
          now: deps.now,
        }),
      },
      {
        provide: ApiKeysService,
        useValue: new ApiKeysService({ port: new ApiKeysRepo(deps.db), now: deps.now }),
      },
      { provide: PartnerOrdersRepo, useValue: new PartnerOrdersRepo(deps.db) },
      {
        provide: WebhooksService,
        useValue: new WebhooksService({
          port: new WebhooksRepo(deps.db),
          key: deps.webhookSecretKey,
          now: deps.now,
        }),
      },
      ...(imports
        ? [
            { provide: OrderImportsService, useValue: imports.service },
            { provide: PartnerOrdersService, useValue: imports.partner },
            { provide: PartnerKeys, useValue: imports.partnerKeys },
            { provide: ShopifyService, useValue: imports.shopify.service },
            { provide: ShopifyTokens, useValue: imports.shopify.tokens },
            { provide: ShopifySecret, useValue: imports.shopify.secret },
          ]
        : []),
    ],
  };
}
