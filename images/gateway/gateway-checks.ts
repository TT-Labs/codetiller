// What a request body may not hold: every way out through a model API.
import { isList, isObject, type JsonObject } from './common.ts'
import { said } from './gateway-text.ts'

/** why a Responses body may not pass (null: it may), and the images it carries */
export interface InputCheck {
  why: string | null
  images: number
}

// Tools the model API runs on its own servers can reach the internet for the agent (web search,
// web fetch, remote MCP servers): a way out that no network rule on the container closes. Only
// tools the client executes pass: those without a type, `custom`, and the client-side families.
const CLIENT_TOOL = /^(custom$|bash_|text_editor_|computer_|memory_)/

// a tool_choice that names no tool, or only client tools (function, custom)
const OPENAI_TOOL_CHOICES = new Set<unknown>(['none', 'auto', 'required'])

// fields that pull in state stored at OpenAI: an earlier response or conversation, or a prompt
// kept there (which may carry server-side tools of its own)
const OPENAI_STORED = ['previous_response_id', 'conversation', 'prompt']

// Tools a Responses client runs itself. Every other type (web_search*, file_search,
// code_interpreter, image_generation, computer_use*, mcp, and whatever comes next) OpenAI might
// run on its own servers: refused.
const OPENAI_CLIENT_TOOLS = new Set(['function', 'custom', 'local_shell', 'apply_patch'])

// service tiers billed at the standard prices a run's budget is counted with
const OPENAI_TIERS = new Set<unknown>(['auto', 'default'])

// parts of a chat completions body that are the agent's own data, which a server fetches nothing
// for: tool and answer schemas (a parameter may be called `image_url`)
const LOCAL_NOT_WALKED = new Set(['tools', 'functions', 'response_format'])
const isDataUrl = (v: unknown) => typeof v === 'string' && /^data:/i.test(v)

/**
 * why a /local/v1/chat/completions body may not pass, or null. Function tools are run by the
 * client; any other type is a tool a server might run itself, and is refused. So is media by
 * URL (`image_url`, `audio_url`, `video_url`, any `…_url`, as a string or as `{ url }`), at any
 * depth: a model server downloads it, which takes data out and asks a host of the operator's
 * network for the agent. A `data:` URL carries its bytes and passes. A `file_id` names a file
 * kept at the server: none of a run's is.
 */
export function localForbidden(body: unknown) {
  if (!isObject(body)) return 'body is not a JSON object'
  const tools = body.tools === undefined ? [] : body.tools
  if (!isList(tools)) return 'tools is not a list'
  for (const tool of tools) {
    const type = isObject(tool) ? tool.type : undefined
    if (type === 'function') continue
    return typeof type === 'string'
      ? `server-side tool ${said(type)} (function tools only)`
      : 'tool without a type (function tools only)'
  }
  // iterative: a deeply nested body must not run the stack out
  const todo = Object.entries(body)
    .filter(([key]) => !LOCAL_NOT_WALKED.has(key))
    .map(([, value]) => value)
  while (todo.length) {
    const v = todo.pop()
    if (isList(v)) {
      for (const child of v) todo.push(child)
      continue
    }
    if (!isObject(v)) continue
    if (Object.hasOwn(v, 'file_id')) return 'file_id (files are not served)'
    for (const [key, value] of Object.entries(v)) {
      if (/_url$/i.test(key) && value !== null && value !== undefined) {
        const url = isObject(value) ? value.url : value
        if (!isDataUrl(url)) return `${said(key)} other than a data: URL`
      }
      todo.push(value)
    }
  }
  return null
}

/** deeper than any real request; far short of what JSON.stringify can take on any host */
export const MAX_DEPTH = 128

/**
 * whether a parsed body nests arrays and objects deeper than MAX_DEPTH (the body itself is depth
 * 0). Iterative: a deep body must not run the stack out here, and once refused it is never
 * serialized again, so the answer does not depend on the host's stack size.
 */
export function tooDeep(body: JsonObject) {
  const stack: [value: JsonObject | unknown[], depth: number][] = [[body, 0]]
  while (stack.length > 0) {
    const [value, depth] = stack.pop() as [JsonObject | unknown[], number]
    if (depth > MAX_DEPTH) return true
    for (const child of isList(value) ? value : Object.values(value))
      if (isObject(child) || isList(child)) stack.push([child, depth + 1])
  }
  return false
}

/** why a /openai/v1/responses body may not pass, or null */
export function responsesForbidden(body: unknown) {
  return responsesCheck(body).why
}

/**
 * A /openai/v1/responses body checked: why it may not pass (or null), and how many images
 * (`input_image` parts, `computer_screenshot` outputs) its `input` carries (each is billed as image tokens, not by its bytes).
 */
export function responsesCheck(body: unknown): InputCheck {
  const no = (why: string) => ({ why, images: 0 })
  if (!isObject(body)) return no('body is not a JSON object')
  const tools = body.tools === undefined ? [] : body.tools
  if (!isList(tools)) return no('tools is not a list')
  for (const tool of tools) {
    const type = isObject(tool) ? tool.type : undefined
    if (typeof type === 'string' && OPENAI_CLIENT_TOOLS.has(type)) continue
    return no(typeof type === 'string' ? `server-side tool ${said(type)}` : 'tool without a type')
  }
  // goes on generating after the answer, read back by a call the gateway does not serve: uncounted
  if (body.background !== undefined && body.background !== false)
    return no('background responses (not budgeted)')
  if (body.service_tier !== undefined && !OPENAI_TIERS.has(body.service_tier))
    return no(`service_tier ${said(body.service_tier)} (not budgeted)`)
  const choice = body.tool_choice
  if (choice !== undefined && !OPENAI_TOOL_CHOICES.has(choice)) {
    const functions = (list: unknown) =>
      isList(list) && list.every((t) => isObject(t) && t.type === 'function')
    const ok =
      isObject(choice) &&
      (choice.type === 'function' ||
        choice.type === 'custom' ||
        (choice.type === 'allowed_tools' && functions(choice.tools)))
    if (!ok) return no('tool_choice other than a function or custom tool')
  }
  for (const field of OPENAI_STORED)
    if (body[field] !== undefined && body[field] !== null)
      return no(`${field} (state stored at OpenAI)`)
  // a string, or nothing: a list would be input items the walk below never sees
  if (
    body.instructions !== undefined &&
    body.instructions !== null &&
    typeof body.instructions !== 'string'
  )
    return no('instructions is not a string')
  return inputCheck(body.input)
}

/**
 * why the `input` of a Responses body may not pass, or null. Anything OpenAI would fetch or look
 * up for the agent is refused, at any depth (message content, a function call's output): an
 * image by URL (a way out: the URL can carry data), a file by URL, by id or inline (its pages
 * are billed as images, past what the reservation counts), a reference to a stored item.
 */
function inputCheck(input: unknown): InputCheck {
  const no = (why: string | null) => ({ why, images: 0 })
  if (input === undefined || typeof input === 'string') return no(null)
  if (!isList(input)) return no('input is not a string or a list')
  let images = 0
  // iterative: a deeply nested body must not run the stack out
  const todo: unknown[] = [input]
  while (todo.length) {
    const v = todo.pop()
    if (isList(v)) {
      // one by one: a list spread into arguments runs the stack out at some 100,000
      for (const child of v) todo.push(child)
      continue
    }
    if (!isObject(v)) continue
    if (v.type === 'item_reference') return no('input item_reference (state stored at OpenAI)')
    for (const field of ['file_url', 'file_id', 'file_data'])
      if (Object.hasOwn(v, field)) return no(`input ${field} (files are not served)`)
    if (Object.hasOwn(v, 'image_url')) {
      const url = v.image_url
      if (!(typeof url === 'string' && /^data:/i.test(url)))
        return no('input image_url other than a data: URL')
    }
    // an image, wherever it sits (an input_image part, a computer_call_output's screenshot): once
    // per object, by its type or its (data:) image_url
    if (
      Object.hasOwn(v, 'image_url') ||
      v.type === 'input_image' ||
      v.type === 'computer_screenshot'
    )
      images++
    for (const child of Object.values(v)) todo.push(child)
  }
  return { why: null, images }
}

/** why a /v1/messages body may not pass, or null */
export function forbidden(body: unknown) {
  if (!isObject(body)) return 'body is not a JSON object'
  if (body.mcp_servers !== undefined && !(isList(body.mcp_servers) && !body.mcp_servers.length))
    return 'mcp_servers (remote MCP)'
  const tools = body.tools === undefined ? [] : body.tools
  if (!isList(tools)) return 'tools is not a list'
  for (const tool of tools) {
    const type = isObject(tool) ? tool.type : undefined
    if (type !== undefined && !(typeof type === 'string' && CLIENT_TOOL.test(type)))
      return `server-side tool ${said(type)}`
  }
  // An object whose source is a URL makes the model API fetch that URL: a way out, as a
  // server-side tool would be. A file id (a `file` source, or a `file_id` key anywhere, such as
  // container_upload's) reads the Files API, which the gateway does not serve. Base64 and text
  // sources carry their bytes and pass. Every object and array of the body is walked, under every
  // key: block shapes the gateway does not know (object-shaped tool results) hide nothing. The walk
  // is iterative and bounded: a deep body neither overflows the stack here nor later.
  // Not walked: the agent's own data, which the model API reads as JSON and fetches nothing for. A
  // tool's `input_schema` (a parameter may be called `file_id`) and a call's `input` (its
  // arguments). What a tool gave back, `tool_result.content`, is content and is walked.
  const stack: [value: JsonObject | unknown[], depth: number, tool: boolean][] = [[body, 0, false]]
  const push = (child: unknown, depth: number, tool: boolean) => {
    if (isObject(child) || isList(child)) stack.push([child, depth, tool])
  }
  while (stack.length > 0) {
    const [value, depth, tool] = stack.pop() as [JsonObject | unknown[], number, boolean]
    if (depth > MAX_DEPTH) return 'body nested too deep'
    if (isList(value)) {
      for (const child of value) push(child, depth + 1, false)
      continue
    }
    const named = typeof value.type === 'string' && /^[a-z0-9_]{1,64}$/.test(value.type)
    const what = named ? `${value.type} block` : 'an object'
    const source = value.source
    const type = isObject(source) ? source.type : undefined
    if (type === 'url') return `${what} with a URL source`
    if (type === 'file') return `${what} with a file source (Files API)`
    if (Object.hasOwn(value, 'file_id')) return `${what} with a file_id (Files API)`
    const own = tool
      ? 'input_schema'
      : value.type === 'tool_use' || value.type === 'server_tool_use'
        ? 'input'
        : undefined
    for (const [key, child] of Object.entries(value)) {
      if (key === own) continue
      if (value === body && key === 'tools' && isList(child))
        for (const t of child) push(t, depth + 2, true)
      else push(child, depth + 1, false)
    }
  }
  // priced differently from the table a run's budget is counted with
  if (body.speed !== undefined && body.speed !== 'standard')
    return `speed ${said(body.speed)} (not budgeted)`
  return null
}
