// Cloudflare Pages Functions 中间件
type Bindings = {
  DB?: D1Database
  JWT_SECRET?: string
}

declare global {
  var DB: D1Database | undefined
  var CF_PAGES: boolean | undefined
  var JWT_SECRET: string | undefined
}

export const onRequest: PagesFunction<Bindings> = async ({ env, next }) => {
  // 设置全局环境变量，供D1适配器使用
  if (env.DB) {
    globalThis.DB = env.DB
    globalThis.CF_PAGES = true
    // Never invent a secret: a hardcoded fallback would allow forging admin tokens.
    globalThis.JWT_SECRET = env.JWT_SECRET
  }

  return next()
}