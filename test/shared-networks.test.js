// Table tests for isPrivateNetworkHost in shared.js: every branch of the
// host classifier, plus normalization and public addresses that must pass.
// Run with: node --test test/shared-networks.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SHARED_SOURCE = fs.readFileSync(path.join(__dirname, "..", "shared.js"), "utf8");

const context = vm.createContext({});
vm.runInContext(SHARED_SOURCE, context, { filename: "shared.js" });
const isPrivateNetworkHost = vm.runInContext("isPrivateNetworkHost", context);

// Each row: [host, expected, why]. The rows are grouped so a failure names the
// branch that broke instead of only the host.
const TABLES = {
  "local names": [
    ["localhost", true, "exact localhost"],
    ["foo.localhost", true, ".localhost suffix"],
    ["printer.local", true, ".local suffix"],
    ["metadata.internal", true, ".internal suffix"],
    ["router.home.arpa", true, ".home.arpa suffix"],
    ["intranet", true, "single-label host"],
    ["", true, "empty host is not public"],
  ],
  "IPv4 special ranges": [
    ["0.0.0.0", true, "0/8"],
    ["0.1.2.3", true, "0/8"],
    ["10.0.0.1", true, "10/8"],
    ["10.255.255.255", true, "10/8 upper bound"],
    ["127.0.0.1", true, "127/8"],
    ["127.255.255.254", true, "127/8 upper bound"],
    ["169.254.1.1", true, "169.254/16 link-local"],
    ["172.16.0.1", true, "172.16/12 lower bound"],
    ["172.31.255.255", true, "172.16/12 upper bound"],
    ["192.168.1.1", true, "192.168/16"],
    ["192.0.0.1", true, "192.0.0/24 reserved"],
    ["192.0.0.0", true, "192.0.0/24 reserved network"],
    ["100.64.0.1", true, "100.64/10 CGNAT lower bound"],
    ["100.127.255.255", true, "100.64/10 CGNAT upper bound"],
    ["198.18.0.1", true, "198.18/15 benchmarking"],
    ["198.19.255.255", true, "198.18/15 upper bound"],
    ["224.0.0.1", true, "224/4 multicast lower bound"],
    ["239.255.255.255", true, "224/4 multicast"],
    ["240.0.0.1", true, "a >= 224 reserved"],
    ["255.255.255.255", true, "broadcast"],
  ],
  "IPv4 public": [
    ["1.1.1.1", false, "public resolver"],
    ["8.8.8.8", false, "public resolver"],
    ["93.184.216.34", false, "ordinary public host"],
    ["11.0.0.1", false, "just outside 10/8"],
    ["126.255.255.255", false, "just outside 127/8"],
    ["128.0.0.1", false, "just outside 127/8"],
    ["169.253.255.255", false, "just outside 169.254/16"],
    ["169.255.0.1", false, "just outside 169.254/16"],
    ["172.15.255.255", false, "just outside 172.16/12"],
    ["172.32.0.1", false, "just outside 172.16/12"],
    ["192.169.0.1", false, "just outside 192.168/16"],
    ["192.0.0.9", false, "192.0.0.9 anycast exception"],
    ["192.0.0.10", false, "192.0.0.10 anycast exception"],
    ["198.17.255.255", false, "just outside 198.18/15"],
    ["198.20.0.1", false, "just outside 198.18/15"],
    ["100.63.255.255", false, "just outside 100.64/10"],
    ["100.128.0.1", false, "just outside 100.64/10"],
    ["223.255.255.255", false, "just below 224/4"],
    ["example.com", false, "DNS name"],
    ["256.0.0.1", false, "invalid octet"],
    ["10.0.0.256", false, "invalid octet"],
    ["10.0.0", false, "not four octets"],
  ],
  "IPv6": [
    ["::", true, "unspecified, ::/96"],
    ["::1", true, "loopback, ::/96"],
    ["::7f00:1", true, "URL-normalized ::127.0.0.1"],
    ["::ffff:127.0.0.1", true, "IPv4-mapped loopback"],
    ["64:ff9b::1", true, "NAT64 well-known prefix"],
    ["64:ff9b:1::1", true, "NAT64 local-use prefix"],
    ["2002::1", true, "6to4"],
    ["2002:c000:204::1", true, "6to4 embedding 192.0.2.4"],
    ["fe80::1", true, "fe80::/10 link-local"],
    ["febf::1", true, "fe80::/10 upper bound"],
    ["fec0::1", true, "deprecated site-local, still fe[89a-f]"],
    ["fc00::1", true, "fc00::/7 unique local"],
    ["fd00::1", true, "fc00::/7 unique local"],
    ["ff02::1", true, "multicast"],
    ["2001:4860:4860::8888", false, "public IPv6"],
    ["2606:4700:4700::1111", false, "public IPv6"],
  ],
  "normalization": [
    ["10.0.0.1.", true, "trailing dot on IPv4"],
    ["10.0.0.1...", true, "several trailing dots"],
    ["LOCALHOST", true, "case-insensitive"],
    ["[::1]", true, "bracketed IPv6"],
    ["[::ffff:127.0.0.1]", true, "bracketed IPv4-mapped"],
    ["[FE80::1]", true, "bracketed, uppercase IPv6"],
    ["[fe80::1]", true, "bracketed IPv6"],
    ["example.com.", false, "trailing dot on public name"],
  ],
};

for (const [name, rows] of Object.entries(TABLES)) {
  test(`isPrivateNetworkHost: ${name}`, () => {
    for (const [host, expected, why] of rows) {
      assert.equal(
        isPrivateNetworkHost(host),
        expected,
        `${JSON.stringify(host)} (${why}) should be ${expected ? "private" : "public"}`,
      );
    }
  });
}
