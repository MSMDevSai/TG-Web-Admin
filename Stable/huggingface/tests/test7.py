from harness import *
from starlette.testclient import TestClient

ok = True
def check(name, cond):
    global ok; print(("PASS " if cond else "FAIL ")+name); ok = ok and bool(cond)

c = TestClient(A.app)
def login(u, p): return c.post("/api/login", json={"username": u, "password": p})
O = {"Authorization": login("owner", "ownerpw").json()["token"]}
def chats():
    return {x["id"]: x for x in c.get("/api/chats", headers=O).json()}

def upd(chat, sender, text, mid):
    return {"update_id": mid, "message": {
        "message_id": mid, "chat": {"id": chat, "type": "private", "first_name": "Cust"},
        "from": {"id": sender, "first_name": "Cust"}, "text": text, "date": 1}}

# --- unread is counted server-side even though the panel was never open here ---
calls.clear()
c.post("/webhook", json=upd(222, 222, "hello", 1))
cs = chats()
check("incoming message charges the unread counter", cs["222"]["unread"] == 1)
check("last message preview is stored on the index", cs["222"]["last_text"] == "hello")
c.post("/webhook", json=upd(222, 222, "again", 2))
check("a second message adds one more", chats()["222"]["unread"] == 2)
check("…and the sidebar preview follows the newest", chats()["222"]["last_text"] == "again")

hist = c.get("/api/chat?id=222", headers=O).json()
check("both messages are in history", [m["text"] for m in hist] == ["hello", "again"])

# --- opening the chat clears it, and the clear is persisted (survives reload) ---
r = c.post("/api/mark-read", headers=O, json={"chatId": "222"})
check("mark-read succeeds", r.status_code == 200 and r.json().get("success") is True)
check("unread is zero after reading", chats()["222"]["unread"] == 0)

# --- the account holder's own message must NOT count as unread ---
s = c.get("/api/settings", headers=O).json()
c.post("/api/settings", headers=O, json={**s, "owner_user_id": "999"})
c.post("/webhook", json=upd(222, 222, "customer again", 3))
check("customer message charges unread again", chats()["222"]["unread"] == 1)
c.post("/webhook", json=upd(222, 999, "my own reply", 4))
cs = chats()
check("the holder's own message does not add to unread", cs["222"]["unread"] == 1)
check("…and still updates the preview", cs["222"]["last_text"] == "my own reply")
check("…marked as the owner in history",
      next(m for m in c.get("/api/chat?id=222", headers=O).json() if m["msg_id"] == 4)["role"] == "owner")

# --- groups work the same way; an unread chat shows in the unread tab count ---
c.post("/webhook", json={"update_id": 5, "message": {
    "message_id": 5, "chat": {"id": -555, "type": "supergroup", "title": "Team"},
    "from": {"id": 333, "first_name": "G"}, "text": "group hi", "date": 1}})
cs = chats()
check("group message charges unread too", cs["-555"]["unread"] == 1 and cs["-555"]["is_group"] is True)
st = c.get("/api/stats", headers=O).json()
check("stats report the total unread count", st["unread_total"] == 2)

# --- glass-button menu settings: editable, normalised, unsafe URLs rejected ---
bad = c.post("/api/settings", headers=O, json={"menu_buttons": [{"text": "x", "url": "javascript:alert(1)"}]})
check("a javascript: menu link is rejected", bad.status_code == 400)
good = c.post("/api/settings", headers=O, json={
    "menu_enabled": False, "menu_show_anon": False, "menu_show_stats": True,
    "menu_welcome": "  hi  ",
    "menu_buttons": [{"text": " Site ", "url": "https://example.com"},
                     {"text": "", "url": "https://ignored.example"},
                     {"text": "TG", "url": "tg://resolve?domain=x"}],
})
check("valid menu settings save", good.status_code == 200 and good.json().get("success") is True)
s2 = c.get("/api/settings", headers=O).json()
check("menu toggles and welcome are persisted",
      s2["menu_enabled"] is False and s2["menu_show_anon"] is False
      and s2["menu_show_stats"] is True and s2["menu_welcome"] == "hi")
check("blank menu buttons are dropped and the rest trimmed",
      s2["menu_buttons"] == [{"text": "Site", "url": "https://example.com"},
                             {"text": "TG", "url": "tg://resolve?domain=x"}])

print("ALL OK" if ok else "SOME FAILED")
