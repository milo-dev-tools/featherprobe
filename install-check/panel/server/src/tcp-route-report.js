// Only hop replies from the currently selected route can identify transit
// networks. No line is inferred from the destination, region or carrier.
const lines = new Map([
  [4134,"ct163"],[4809,"cn2"],[4837,"cu4837"],[9929,"cu9929"],[10099,"cug"],
  [58453,"cmi"],[58807,"cmin2"],[9808,"cmnet"],[4538,"cernet"],
]);
const continuing = new Set(["hop","timeout","unknown"]);
const setup = new Set(["dns_failed","no_public_address","no_listener"]);

function validAddress(address,family,terminal) {
  if (family === "4") {
    const octets = address.split(".").map(Number);
    if (octets.length !== 4 || octets.some(n=>!Number.isInteger(n) || n<0 || n>255) ||
        octets.join(".") !== address) return false;
    const [a,b,c] = octets;
    if (!a || a===127 || a>=224) return false;
    if (!terminal) return true;
    return !(a===10 || (a===100 && b>=64 && b<=127) || (a===169 && b===254) ||
      (a===172 && b>=16 && b<=31) || (a===192 && (b===168 || (b===0 && [0,2].includes(c)) ||
      (b===88 && c===99))) || (a===198 && (b===18 || b===19 || (b===51 && c===100))) ||
      (a===203 && b===0 && c===113));
  }
  // Require a canonical, unscoped v6 literal. This is parsing only.
  if (!/^[a-f0-9:]+$/.test(address) || /^(::|::1|::ffff:.*|ff[0-9a-f]{2}:.*)$/.test(address)) return false;
  try {
    if (new URL("http://["+address+"]/").hostname !== "["+address+"]") return false;
  } catch {return false;}
  if (!terminal) return true;
  const [prefix,subnet] = address.split(":").map(n=>parseInt(n || "0",16));
  return prefix>=0x2000 && prefix<=0x3fff && prefix!==0x2002 &&
    !(prefix===0x2001 && (subnet<=0x1ff || subnet===0xdb8)) && !(prefix===0x3fff && subnet<=0xfff);
}

// The generic checker has already verified the wire types, bounds and keys.
// Require each requested round in order, including unanswered TTLs. The
// resolver pins one destination across all rounds for the same target.
export function validTcpRoute(rows,params) {
  const {region,carriers,rounds,ip,max_hops} = params ?? {};
  if (!["bj","sh","gd","sc"].includes(region) || !["4","6"].includes(ip) ||
      !Array.isArray(carriers) || !carriers.length || new Set(carriers).size!==carriers.length ||
      !carriers.every(c=>["ct","cu","cm"].includes(c)) || ![1,2,3].includes(rounds) ||
      !Number.isInteger(max_hops) || max_hops<1 || max_hops>25) return false;
  let index = 0;
  for (const carrier of carriers) {
    const target=region+"_"+carrier, start=index;
    let peer=null;
    for (let round=1;round<=rounds;round++) {
      for (let hop=1;hop<=max_hops;hop++) {
        const r=rows[index++];
        if (!r || r.target!==target || r.ip!==ip || r.round!==round || r.hop!==hop ||
            (setup.has(r.status) && hop!==1)) return false;
        const terminal=r.status==="reached" || r.status==="refused";
        const silent=r.address===null;
        if (silent !== (r.rtt_ms===null) || (silent && r.asn!==null) ||
            (!silent && Math.round(r.rtt_ms*100)/100!==r.rtt_ms) ||
            (r.country!==null && (r.asn===null || !/^[A-Z]{2}$/.test(r.country))) ||
            (r.status!=="unreachable" && (terminal || r.status==="hop")===silent) ||
            (!silent && !validAddress(r.address,ip,terminal || r.asn!==null))) return false;
        if (terminal) {
          if (peer!==null && peer!==r.address) return false;
          peer=r.address;
        }
        if (!continuing.has(r.status)) break;
      }
    }
    for (let i=start;i<index;i++) {
      const r=rows[i];
      const transit=r.status==="hop" && r.address!==peer;
      if (r.line !== (transit && lines.get(r.asn) || "unknown")) return false;
    }
  }
  return index===rows.length;
}
