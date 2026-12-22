declare module 'hubot' {
  import type { Server } from 'node:http'

  export class User {
    constructor (id: string, options?: Record<string, unknown>)
    id: string
    name: string
    // not core; Roles.ts adds this per-user
    roles?: string[]
    room?: string
    // attached by the discord adapter
    message?: DiscordMessage
  }

  export class TextMessage {
    constructor (user: User, text: string, id?: string | number)
    user: User
    text: string
    // verbatim, doubles omit it
    id?: string | number
    room: string
  }

  // deliberately loose; tests only inspect the strings
  export interface Envelope {
    room?: string
    user?: User
    message?: TextMessage
  }

  // base class for the test double; only the used members
  export class Adapter {
    constructor (robot: Robot)
    robot: Robot
    name?: string
    send(envelope: Envelope, ...strings: string[]): Promise<void>
    reply(envelope: Envelope, ...strings: string[]): Promise<void>
    emote(envelope: Envelope, ...strings: string[]): Promise<void>
    topic(envelope: Envelope, ...strings: string[]): Promise<void>
    play(envelope: Envelope, ...strings: string[]): Promise<void>
    run(): void | Promise<void>
    close(): void
    emit(event: string, ...args: unknown[]): boolean
    on(event: string, listener: (...args: unknown[]) => void): this
  }

  // module name or module-shaped object, per Robot's constructor
  export interface AdapterModule {
    use(robot: Robot): Adapter | Promise<Adapter>
  }

  // only group 0 always exists
  export type MatchArray = Omit<RegExpMatchArray, number> & {
    [index: number]: string | undefined
    0: string
  }

  // attachments, per the discord adapter's sendWithDelegate
  export interface FilesPayload {
    files: { file: string; name: string; description?: string }[]
  }

  export class Response {
    message: TextMessage & { user: User & { message?: DiscordMessage } }
    match: MatchArray
    envelope: unknown
    reply(message: string): Promise<void>
    send(message: string | FilesPayload): Promise<void>
  }

  export class Brain {
    data: {
      users: Record<string, User>
      _private: Record<string, unknown>
      [key: string]: unknown
    }
    // unchecked, older builds wrote it
    get<T = unknown>(key: string): T | undefined
    set(key: string, value: unknown): void
    remove(key: string): void
    userForId(id: string, options?: { name?: string }): User
    usersForFuzzyName(fuzzyName: string): User[]
    on(event: 'connected' | 'loaded' | 'save' | 'close', listener: (...args: unknown[]) => void): void
    emit(event: string, ...args: unknown[]): boolean
    setMaxListeners(n: number): this
    getMaxListeners(): number
  }

  export interface MiddlewareContext {
    response: Response
  }

  export type Middleware = (context: MiddlewareContext) => boolean | Promise<boolean>

  export interface ListenerMiddlewareContext {
    listener: { regex?: RegExp, options?: { id?: string | null, hint?: boolean } }
    response: Response
  }

  export interface ResponseMiddlewareContext {
    response: Response
    strings: string[]
    method: string
  }

  export interface ListenerOptions {
    id?: string
    // false: no blocked hint
    hint?: boolean
  }

  export class Robot {
    constructor (adapter: string | AdapterModule, httpd?: boolean, name?: string, alias?: string)

    name: string
    alias?: string
    brain: Brain
    logger: { info(msg: string): void; warn(msg: string): void; error(msg: string): void; debug(msg: string): void }
    commands: { unregister(name: string): void }
    listeners?: readonly unknown[]
    adapter: Adapter & { client?: DiscordClient; [key: string]: unknown }
    router: ExpressLike
    server?: Server

    respond(regex: RegExp, callback: (res: Response) => unknown): void
    respond(regex: RegExp, options: ListenerOptions, callback: (res: Response) => unknown): void
    hear(regex: RegExp, callback: (res: Response) => unknown): void
    hear(regex: RegExp, options: ListenerOptions, callback: (res: Response) => unknown): void
    listen(matcher: (message: TextMessage) => MatchArray | RegExpMatchArray | boolean | null, options: ListenerOptions, callback: (res: Response) => unknown): void
    receiveMiddleware(middleware: Middleware): void
    listenerMiddleware(middleware: (context: ListenerMiddlewareContext) => boolean | Promise<boolean>): void
    responseMiddleware(middleware: (context: ResponseMiddlewareContext) => boolean | Promise<boolean>): void
    helpCommands(): string[]
    messageRoom(room: string, message: string): Promise<void>

    // used by the test harness, not scripts
    loadAdapter(adapter?: string): Promise<void>
    loadFile(path: string, filename: string): Promise<void>
    load(path: string): Promise<void>
    loadExternalScripts(packages: string[]): Promise<void>
    run(): Promise<void>
    shutdown(): void
    receive(message: TextMessage): Promise<void>
    on(event: string, listener: (...args: never[]) => void): void
    emit(event: string, ...args: unknown[]): void
  }

  // handlers type their own req/res
  interface ExpressLike {
    get(path: string, handler: (req: never, res: never) => unknown): void
    post(path: string, handler: (req: never, res: never) => unknown): void
  }

  // loose, doubles are partial
  export interface DiscordClient {
    // scripts guard typeof client.on before subscribing
    on?: {
      (event: 'messageReactionAdd' | 'messageReactionRemove', listener: (reaction: DiscordReaction, user: DiscordUser) => void): void
      (event: string, listener: (...args: unknown[]) => void): void
    }
    isReady?(): boolean
    user?: { id?: string; tag?: string; username?: string; setActivity?(text: string, opts: { type: number }): void }
    guilds?: { cache?: { size: number } }
    channels?: { cache?: Map<string, Partial<DiscordChannel>> & { size?: number }; fetch?(id: string): Promise<DiscordChannel | null> }
    users?: { cache?: { size: number } }
    ws?: { ping: number; status: number }
    uptime?: number
  }

  export interface DiscordChannel {
    name?: string
    send(content: string | { content: string; flags?: number; allowedMentions?: { parse: string[] } }): Promise<DiscordMessage>
    messages: { fetch(query: string | { message: string; cache?: boolean }): Promise<DiscordMessage> }
  }

  export interface DiscordMessage {
    id: string
    channelId: string
    channel: DiscordChannel
    content?: string
    author?: { id: string; username?: string }
    member?: { displayName?: string } | null
    mentions?: {
      users?: Map<string, { username?: string; globalName?: string | null }>
      roles?: Map<string, { tags?: { botId?: string } | null }>
    }
    attachments?: Map<string, { url: string }>
    reactions: { cache: Map<string, DiscordReaction> }
    react(emoji: string): Promise<DiscordReaction>
  }

  export interface DiscordReaction {
    emoji: { name: string }
    count: number
    partial: boolean
    message: DiscordMessage
    fetch(): Promise<DiscordReaction>
  }

  export interface DiscordUser {
    id: string
    bot: boolean
    username?: string
  }
}

declare module 'sentiment' {
  export interface SentimentResult {
    score: number
    comparative: number
    tokens: string[]
    words: string[]
    positive: string[]
    negative: string[]
  }

  export default class Sentiment {
    analyze(text: string): SentimentResult
  }
}
