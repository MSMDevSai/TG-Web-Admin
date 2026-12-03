from harness import *
from harness import BIZ
import asyncio

loop = asyncio.new_event_loop(); run = lambda c: loop.run_until_complete(c)
ok = True
def check(name, cond):
    global ok; print(("PASS " if cond else "FAIL ")+name); ok = ok and bool(cond)

CHAT = "7001"

async def main():
    # Build a chat big enough to be chunked (HISTORY_CHUNK = 300).
    n = A.HISTORY_CHUNK * 2 + 25
    for i in range(n):
        await A.append_history(CHAT, {"id": str(i), "msg_id": i + 1, "role": "user",
                                      "text": f"m{i}", "time": "1", "ts": i})
    man = json.loads(await A.kv.get(A._history_manifest_key(CHAT)))
    check("large chat is stored as chunks", man["chunks"] == 3 and man["n"] == n)

    raw0 = await A.kv.get(A._history_chunk_key(CHAT, 0))
    raw1 = await A.kv.get(A._history_chunk_key(CHAT, 1))
    raw2 = await A.kv.get(A._history_chunk_key(CHAT, 2))

    # Patch a message in the FIRST chunk via the reaction path.
    async with A.chat_locks[CHAT]:
        hit = await A.patch_history_message(CHAT, msg_id=5, their_reaction="🔥")
    check("patch reports the message was found", hit is True)
    r0 = await A.kv.get(A._history_chunk_key(CHAT, 0))
    check("only the touched chunk was rewritten",
          r0 != raw0 and await A.kv.get(A._history_chunk_key(CHAT, 1)) == raw1
          and await A.kv.get(A._history_chunk_key(CHAT, 2)) == raw2)
    hist = await A.get_history(CHAT)
    check("patched field is visible in the merged history",
          next(m for m in hist if m["msg_id"] == 5)["their_reaction"] == "🔥")
    check("manifest/count unchanged by a patch",
          json.loads(await A.kv.get(A._history_manifest_key(CHAT)))["n"] == n)

    # Patch by the panel's own internal id too (the edit path).
    async with A.chat_locks[CHAT]:
        await A.patch_history_message(CHAT, msg_id=None, internal_id=str(A.HISTORY_CHUNK + 10), text="edited")
    hist = await A.get_history(CHAT)
    check("internal-id patch hit the right message",
          next(m for m in hist if m["id"] == str(A.HISTORY_CHUNK + 10))["text"] == "edited")
    check("…and again touched only its chunk",
          await A.kv.get(A._history_chunk_key(CHAT, 0)) == r0
          and await A.kv.get(A._history_chunk_key(CHAT, 2)) == raw2)

    # Delete one message from the middle chunk.
    before1 = await A.kv.get(A._history_chunk_key(CHAT, 1))
    async with A.chat_locks[CHAT]:
        removed = await A.delete_history_messages(CHAT, [A.HISTORY_CHUNK + 1])
    check("delete reports one removed message", removed == 1)
    check("delete rewrote only the affected chunk",
          await A.kv.get(A._history_chunk_key(CHAT, 1)) != before1
          and await A.kv.get(A._history_chunk_key(CHAT, 0)) == r0)
    hist = await A.get_history(CHAT)
    check("deleted message is gone from merged history",
          all(m["msg_id"] != A.HISTORY_CHUNK + 1 for m in hist) and len(hist) == n - 1)
    check("manifest count follows the delete",
          json.loads(await A.kv.get(A._history_manifest_key(CHAT)))["n"] == n - 1)

    # Missing message is a no-op, not an error.
    async with A.chat_locks[CHAT]:
        gone = await A.patch_history_message(CHAT, msg_id=999999, text="x")
    check("patching an unknown message writes nothing", gone is False)

    # Paging still works after chunk surgery.
    page = await A.get_history_page(CHAT, limit=50)
    check("newest page after chunk surgery has the expected tail",
          len(page) == 50 and page[-1]["msg_id"] == n)
    older = await A.get_history_page(CHAT, limit=50, before_id=page[0]["id"])
    check("older page continues immediately before it",
          len(older) == 50 and older[-1]["id"] == str(int(page[0]["id"]) - 1))

    # Legacy (unchunked) chats still patch/delete correctly.
    small = "7002"
    await A.append_history(small, {"id": "1", "msg_id": 11, "role": "user", "text": "a", "ts": 1})
    await A.append_history(small, {"id": "2", "msg_id": 12, "role": "user", "text": "b", "ts": 2})
    async with A.chat_locks[small]:
        await A.patch_history_message(small, msg_id=11, text="A")
    async with A.chat_locks[small]:
        await A.delete_history_messages(small, [12])
    h = await A.get_history(small)
    check("legacy chat patch+delete work", len(h) == 1 and h[0]["text"] == "A")

asyncio.run(main())
print("ALL OK" if ok else "SOME FAILED")
