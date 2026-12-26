import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { pluginZip } from "@fastgo/woocommerce";
import { GenericContainer, Network, type StartedTestContainer, Wait } from "testcontainers";

// PRO-08: a real shop (WordPress, WooCommerce, MariaDB) in containers, with the plugin installed from the very zip a merchant downloads.
// The shop and the API call each other over HTTPS through one TLS proxy here, under the names SHOP_HOST and API_HOST.

const WORDPRESS =
  process.env.SHOP_WORDPRESS ??
  "wordpress@sha256:5514072bf6fadd563e98959724880fbc0afb99455a8644e878d373aabf7706d5"; // 7.1, PHP 8.3
const WP_CLI = "wordpress@sha256:37143993f895ab1f081fd95155013e2eacdd8614cd6cbb9324f0a1ee2e63e9d2"; // cli-php8.2
const MARIADB = "mariadb@sha256:a106fece95d9c406df814614fb6c7922df0687a04b38810c794223e12758eca0"; // 11.4
const WOO = {
  version: process.env.SHOP_WOO ?? "11.4.1",
  sha256:
    process.env.SHOP_WOO_SHA256 ??
    "6070f03b539574e8f74e1fecbe46f310f8319bdc5b75e67f2c080c1f0834b478",
};
export const SHOP_HOST = "boutique.example";
export const API_HOST = "gofast.example";
export const ADMIN = { user: "patronne", password: "mot-de-passe-de-test" };

const PLUGIN_DIR = path.resolve(import.meta.dirname, "../../../../packages/woocommerce/plugin");

export type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string };

/** What the proxy does to the next calls of the shop to the API: `lose` lets the API work and drops its answer. */
export type Fault = "lose" | "busy" | null;

function certificate() {
  const dir = mkdtempSync(path.join(tmpdir(), "gofast-shop-"));
  const at = (name: string) => path.join(dir, name);
  execFileSync(
    "openssl",
    [
      ..."req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=gofast-test".split(" "),
      ...["-keyout", at("key.pem"), "-out", at("cert.pem")],
      ...["-addext", `subjectAltName=DNS:${SHOP_HOST},DNS:${API_HOST}`],
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(at("key.pem")), cert: readFileSync(at("cert.pem")) };
}

/** The published WooCommerce, checked by its hash; kept in the temporary folder between two runs. */
function wooZip(): string {
  const file = path.join(tmpdir(), `woocommerce-${WOO.version}.zip`);
  const ok = () =>
    existsSync(file) &&
    createHash("sha256").update(readFileSync(file)).digest("hex") === WOO.sha256;
  if (!ok())
    execFileSync("curl", [
      ..."-fsSL --retry 3 --max-time 180 -o".split(" "),
      file,
      `https://downloads.wordpress.org/plugin/woocommerce.${WOO.version}.zip`,
    ]);
  if (!ok()) throw new Error(`WooCommerce ${WOO.version} is not the file this test expects`);
  return file;
}

export class Shop {
  fault: Fault = null;
  /** What happens in the shop while its next order is on its way. */
  meanwhile: (() => Promise<unknown>) | null = null;
  /** The calls of the shop to the API, as `POST /v1/partner/orders`. */
  readonly calls: string[] = [];
  private shopPort = 0;
  private readonly tls = certificate();
  private readonly server: https.Server;
  private readonly stops: (() => Promise<unknown>)[] = [];
  private wp!: StartedTestContainer;

  constructor(private readonly apiPort: number) {
    this.server = https.createServer(this.tls, (req, res) => void this.forward(req, res));
  }

  get port() {
    return (this.server.address() as AddressInfo).port;
  }
  get ca() {
    return this.tls.cert;
  }

  private async forward(req: http.IncomingMessage, res: http.ServerResponse) {
    const toApi = req.headers.host?.startsWith(API_HOST) ?? false;
    const fault = toApi && req.method === "POST" ? this.fault : null;
    if (toApi) this.calls.push(`${req.method} ${req.url}`);
    if (fault === "busy") {
      res.writeHead(429, { "retry-after": "7", "content-type": "application/json" });
      return void res.end(
        JSON.stringify({ code: "TOO_MANY_ATTEMPTS", message: "", fields: [], trace_id: "t" }),
      );
    }
    const meanwhile = toApi && req.method === "POST" ? this.meanwhile : null;
    if (meanwhile) {
      this.meanwhile = null;
      await meanwhile();
    }
    const up = http.request(
      {
        host: "127.0.0.1",
        port: toApi ? this.apiPort : this.shopPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, "x-forwarded-proto": "https" },
      },
      (from) => {
        if (fault === "lose") {
          from.resume();
          return void from.on("end", () => res.destroy());
        }
        res.writeHead(from.statusCode ?? 502, from.headers);
        from.pipe(res);
      },
    );
    up.on("error", () => res.destroy());
    req.pipe(up);
  }

  async start(): Promise<this> {
    const zip = wooZip();
    await new Promise<void>((done) => this.server.listen(0, "0.0.0.0", done));
    this.stops.push(async () => this.server.close());
    const network = await new Network().start();
    this.stops.push(() => network.stop());
    const db = { MARIADB_DATABASE: "wp", MARIADB_USER: "wp", MARIADB_PASSWORD: "wp-test" };
    const [mariadb, cli] = await Promise.all([
      new GenericContainer(MARIADB)
        .withNetwork(network)
        .withNetworkAliases("db")
        .withEnvironment({ ...db, MARIADB_RANDOM_ROOT_PASSWORD: "1" })
        .withTmpFs({ "/var/lib/mysql": "rw" })
        .withWaitStrategy(Wait.forLogMessage(/ready for connections.*/, 2))
        .start(),
      new GenericContainer(WP_CLI).withEntrypoint(["sleep"]).withCommand(["300"]).start(),
    ]);
    this.stops.push(() => mariadb.stop());
    const phar = await cli.copyArchiveFromContainer("/usr/local/bin/wp");
    this.wp = await new GenericContainer(WORDPRESS)
      .withNetwork(network)
      .withExtraHosts([{ host: API_HOST, ipAddress: "host-gateway" }])
      .withEnvironment({
        WORDPRESS_DB_HOST: "db",
        WORDPRESS_DB_NAME: "wp",
        WORDPRESS_DB_USER: "wp",
        WORDPRESS_DB_PASSWORD: "wp-test",
        WORDPRESS_DEBUG: "1",
        // No outside service: WordPress may call the API of this test only. The queue runs when the test says so.
        WORDPRESS_CONFIG_EXTRA: [
          "define('WP_HTTP_BLOCK_EXTERNAL', true);",
          `define('WP_ACCESSIBLE_HOSTS', '${API_HOST}');`,
          "define('DISABLE_WP_CRON', true);",
          "define('WP_DEBUG_LOG', true); define('WP_DEBUG_DISPLAY', false);",
        ].join("\n"),
      })
      .withExposedPorts(80)
      .withCopyFilesToContainer([{ source: zip, target: "/tmp/woocommerce.zip" }])
      .withCopyContentToContainer([
        { content: this.tls.cert.toString(), target: "/tmp/ca.pem" },
        {
          content: Buffer.from(
            pluginZip({ pluginDir: PLUGIN_DIR, siteUrl: `https://${API_HOST}:${this.port}` }),
          ),
          target: "/tmp/gofast.zip",
        },
        {
          // The certificate of this test is trusted, no mail leaves, and the queue never starts by itself from an admin page.
          content: `<?php
add_filter('http_request_args', fn($a) => ['sslcertificates' => '/tmp/ca.pem'] + $a);
add_filter('pre_wp_mail', '__return_true');
add_filter('action_scheduler_allow_async_request_runner', '__return_false');`,
          target: "/var/www/html/wp-content/mu-plugins/test.php",
        },
      ])
      .withWaitStrategy(Wait.forLogMessage(/resuming normal operations/))
      .start();
    this.stops.push(() => this.wp.stop());
    await this.wp.copyArchiveToContainer(phar as Readable, "/usr/local/bin");
    await cli.stop();
    this.shopPort = this.wp.getMappedPort(80);

    await this.wpCli(
      "core",
      "install",
      `--url=https://${SHOP_HOST}`,
      "--title=Boutique Fictive",
      `--admin_user=${ADMIN.user}`,
      `--admin_password=${ADMIN.password}`,
      "--admin_email=patronne@boutique.example",
      "--skip-email",
    );
    await this.wpCli("rewrite", "structure", "/%postname%/");
    await this.wpCli("plugin", "install", "/tmp/woocommerce.zip", "--activate");
    // WooCommerce ends one of the first commands after it is switched on, before that command starts: no output, no error.
    let installed = "";
    for (let i = 0; i < 3 && !installed.includes("Success"); i++)
      installed = await this.wpCli("plugin", "install", "/tmp/gofast.zip", "--activate");
    if (!installed.includes("Success")) throw new Error(`Plugin not installed: ${installed}`);
    await this.php(`
      update_option('woocommerce_currency', 'TND');
      update_option('woocommerce_price_num_decimals', 3);
      update_option('woocommerce_weight_unit', 'kg');
      update_option('woocommerce_default_country', 'TN');
      update_option('woocommerce_coming_soon', 'no');
      update_option('woocommerce_onboarding_profile', ['skipped' => true]);
      update_option('woocommerce_cod_settings', ['enabled' => 'yes', 'title' => 'A la livraison']);
      update_option('woocommerce_bacs_settings', ['enabled' => 'yes', 'title' => 'Virement']);
      $zone = new WC_Shipping_Zone(0);
      $zone->add_shipping_method('free_shipping');
      $zone->add_shipping_method('local_pickup');
    `);
    return this;
  }

  async stop() {
    for (const stop of this.stops.reverse()) await stop().catch(() => undefined);
  }

  async exec(command: string[]): Promise<string> {
    const r = await this.wp.exec(command);
    if (r.exitCode !== 0)
      throw new Error(`${command.slice(0, 4).join(" ")}: ${r.stdout}${r.stderr}`);
    return r.stdout.trim();
  }
  wpCli(...args: string[]) {
    return this.exec(
      "php -d memory_limit=512M /usr/local/bin/wp --allow-root --path=/var/www/html"
        .split(" ")
        .concat(args),
    );
  }
  /** Runs PHP inside the shop, as a plugin would; answers what it prints. */
  php(code: string) {
    return this.wpCli("eval", code);
  }
  /** Runs what waits in the queue of the shop and is due. */
  runQueue() {
    return this.wpCli(
      "action-scheduler",
      "run",
      "--hooks=gofast_send_order,gofast_sync_order",
      "--force",
    );
  }

  /** One HTTPS request to the shop, as the internet sees it. */
  request(
    method: string,
    url: string,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<Answer> {
    return new Promise((done, fail) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port: this.port,
          servername: SHOP_HOST,
          ca: this.ca,
          method,
          path: url,
          agent: false,
          headers: {
            host: SHOP_HOST,
            ...headers,
            ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }),
          },
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on("data", (d: Buffer) => parts.push(d));
          res.on("end", () =>
            done({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(parts).toString(),
            }),
          );
        },
      );
      req.on("error", fail);
      req.end(body);
    });
  }

  /** A person signed in to the WordPress of the shop. */
  async signIn(user = ADMIN.user, password = ADMIN.password): Promise<Visitor> {
    const v = new Visitor(this);
    await v.get("/wp-login.php");
    const r = await v.post("/wp-login.php", { log: user, pwd: password, testcookie: "1" });
    if (r.status !== 302) throw new Error(`Sign-in refused: ${r.status}`);
    return v;
  }
}

/** A browser without JavaScript: cookies, and forms sent as the page wrote them. */
export class Visitor {
  private readonly cookies = new Map<string, string>();
  constructor(private readonly shop: Shop) {}

  private async send(method: string, url: string, body?: string): Promise<Answer> {
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const answer = await this.shop.request(
      method,
      url,
      { cookie, ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      body,
    );
    for (const line of answer.headers["set-cookie"] ?? []) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
      if (name) this.cookies.set(name, value ?? "");
    }
    return answer;
  }
  get(url: string) {
    return this.send("GET", url);
  }
  post(url: string, fields: Record<string, string> | [string, string][]) {
    return this.send("POST", url, new URLSearchParams(fields).toString());
  }
  /** Posts, then opens the page it leads to. */
  async submit(url: string, fields: Record<string, string> | [string, string][]) {
    const r = await this.post(url, fields);
    if (r.status !== 302) return r;
    const to = new URL(r.headers.location!, `https://${SHOP_HOST}`);
    return this.get(to.pathname + to.search);
  }
}

/** What a person reads on a page, for the message of a failed test. */
export const words = (html: string) =>
  // eslint-disable-next-line regexp/no-super-linear-move -- pages of the test shop only
  html.replace(/<(script|style)[\s\S]*?<\/\1>|<[^>]*>/g, " ").replace(/\s+/g, " ");

/** The value of a hidden field of the form that holds `marker`. */
export function hidden(html: string, marker: string, name = "_wpnonce"): string {
  const form = html.split("<form").find((f) => f.includes(marker)) ?? "";
  const tag = new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(form)?.[0] ?? "";
  const value = /value="([^"]*)"/.exec(tag)?.[1];
  if (!value) throw new Error(`No ${name} near ${marker}: ${words(html).slice(0, 400)}`);
  return value;
}
