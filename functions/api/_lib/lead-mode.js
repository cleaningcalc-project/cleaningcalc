export function leadMode(request, env) {
 if(env.CALCULATOR_LEADS === "enabled")return "enabled";
 if(env.CALCULATOR_LEADS === "off")return null;
 return /^[a-z0-9-]+\.cleaningcalc\.pages\.dev$/.test(new URL(request.url).hostname) ? "preview" : null;
}
