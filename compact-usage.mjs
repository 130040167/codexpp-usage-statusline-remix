import { DatabaseSync } from "node:sqlite";
import { open } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = process.env.CODEX_HOME || join(homedir(), ".codex");
const cache = new Map();

function readRows(file, sql, id) {
  const path = join(home, file);
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, {readOnly:true});
  try { return db.prepare(sql).all(id); }
  finally { db.close(); }
}

// 只保留计数。用户发出新消息后，上一轮推理才进入历史估算。
function item(state, q) {
  if (q.type === "message" && q.role === "user") state.history = state.reasoning;
  if (q.type === "reasoning" && q.encrypted_content) {
    state.reasoning += Math.ceil(Math.max(0, Math.floor(q.encrypted_content.length * 3 / 4) - 650) / 4);
  }
  if (q.type === "function_call_output" && typeof q.output === "string") {
    // 部分工具输出没有 call_id，仍要计入输出正文。
    state.extra += Math.ceil((Buffer.byteLength(q.output) + (q.call_id?.length ?? 0)) / 4);
  }
}

function consume(state, {type, payload:q, timestamp}) {
  if (type === "compacted") {
    state.history = state.reasoning = 0;
    for (const entry of q.replacement_history || []) item(state,entry);
    state.extra = 0;
  } else if (type === "response_item") item(state,q);
  else if (type === "token_usage_record") {
    state.turn = q.turn_id;
    state.extra = 0;
  } else if (type === "event_msg" && q.type === "task_started") state.turn = q.turn_id;
  else if (type === "event_msg" && q.type === "token_count" && q.info?.last_token_usage) {
    const native = q.info.last_token_usage.total_tokens;
    const reasoning = q.info.last_usage_includes_reasoning ? 0 : state.history;
    const at = Date.parse(timestamp);
    state.rows.push({at,turn:state.turn,native,window:q.info.model_context_window,reasoning,extra:state.extra});
    if (state.rows.length > 160) state.rows.shift();
  }
}

async function update(id) {
  const path = readRows("state_5.sqlite", "SELECT rollout_path FROM threads WHERE id=?", id)[0]?.rollout_path;
  if (!path) return [];
  const fd = await open(path,"r");
  let state = cache.get(id);
  try {
    const {size,ino} = await fd.stat();
    if (state?.path !== path || state.ino !== ino || size < state.offset) {
      state = {path,ino,offset:0,reasoning:0,history:0,extra:0,rows:[]};
    } else state = {...state,rows:state.rows.slice()};
    // 固定读取边界，写到一半的最后一行留给下次增量读取。
    if (size > state.offset) {
      const stream = fd.createReadStream({start:state.offset,end:size-1,autoClose:false,encoding:"utf8",highWaterMark:262144});
      let tail = "";
      for await (const chunk of stream) {
        const lines = (tail+chunk).split("\n");
        tail = lines.pop();
        for (const line of lines) {
          state.offset += Buffer.byteLength(line)+1;
          if (/"type":"(?:response_item|compacted|token_usage_record|event_msg)"/.test(line.slice(0,100))) consume(state,JSON.parse(line));
        }
      }
    }
    cache.delete(id);
    cache.set(id,state);
    if (cache.size > 4) cache.delete(cache.keys().next().value);
  } finally { await fd.close(); }

  const logs = readRows("logs_2.sqlite", `SELECT ts*1000+ts_nanos/1000000 AS at, substr(feedback_log_body,-650) AS body
    FROM logs WHERE thread_id=? AND target='codex_core::session::turn'
    AND feedback_log_body LIKE '%post sampling token usage%' ORDER BY ts DESC,ts_nanos DESC LIMIT 160`,id);
  const samples = logs.flatMap(({at,body}) => {
    const m = body.match(/post sampling token usage turn_id=(\S+) .*?auto_compact_scope_tokens=(\d+) .*?auto_compact_limit_scope=Total .*?full_context_window_limit=Some\((\d+)\)/);
    return m ? [{at,turn:m[1],total:Number(m[2]),window:Number(m[3])}] : [];
  });
  return state.rows.map(({at,turn,native,window,reasoning,extra}) => {
    const match = samples.find(s=>s.turn===turn && s.window===window && Math.abs(s.at-at)<=500 &&
      !state.rows.some(r=>r.turn===turn && r.at!==at && Math.abs(s.at-r.at)<=Math.abs(s.at-at)));
    return {at,native,window,reasoning,extra,total:match?.total ?? native+reasoning+extra,actual:!!match};
  });
}

const pending = new Map();
export function compactUsage(id) {
  if (typeof id !== "string" || !id) throw new TypeError("缺少会话 ID");
  if (!pending.has(id)) pending.set(id,update(id).finally(()=>pending.delete(id)));
  return pending.get(id);
}
