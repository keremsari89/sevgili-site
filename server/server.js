import { WebSocketServer } from "ws";
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---- static server for /public ----
const publicDir = path.join(__dirname, "..", "public");
const server = http.createServer((req, res) => {
  let p = req.url.split("?")[0];
  if (p === "/") p = "/index.html";
  const filePath = path.join(publicDir, p);

  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403); return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    const ext = path.extname(filePath).toLowerCase();
    const mime = ({
      ".html":"text/html",
      ".js":"text/javascript",
      ".css":"text/css",
      ".png":"image/png",
      ".jpg":"image/jpeg",
      ".jpeg":"image/jpeg",
      ".webp":"image/webp"
    })[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

/**
 * Rooms in memory (simple, deploy edince resetlenir)
 * roomCode -> { code, clients[], game, shared }
 *
 * shared:
 *  nextMeetISO: string | null
 *  lists: { movies[], places[], watch[] }
 *  firsts: [{id,title,text,date?}]
 *  checkins: { [YYYY-MM-DD]: { [playerIndex]: { mood, note, ts } } }
 */
const rooms = new Map();

function randCode(len=5){
  const chars="ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let s="";
  for(let i=0;i<len;i++) s+=chars[Math.floor(Math.random()*chars.length)];
  return s;
}
function send(ws, obj){
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}
function broadcast(room, obj){
  room.clients.forEach(c => send(c.ws, obj));
}

const SUITS = ["H","D","C","S"];
const RANKS = ["A","2","3","4","5","6","7","8","9","10","J","Q","K"];

function newDeck(){
  const d=[];
  for(const s of SUITS){
    for(const r of RANKS){
      d.push({suit:s, rank:r, id:`${s}-${r}-${Math.random().toString(16).slice(2)}`});
    }
  }
  return d;
}
function shuffle(arr){
  for(let i=arr.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [arr[i],arr[j]]=[arr[j],arr[i]];
  }
  return arr;
}
function isPlayable(card, top, currentSuit){
  if(card.rank === "7") return true;              // 7 = wild
  return card.rank === top.rank || card.suit === currentSuit;
}

function ensureRoom(code){
  if(!rooms.has(code)){
    rooms.set(code, {
      code,
      clients: [],
      game: null,
      shared: {
        nextMeetISO: null,
        lists: { movies:[], places:[], watch:[] },
        firsts: [],
        checkins: {}
      }
    });
  }
  return rooms.get(code);
}

function startGame(room){
  const deck = shuffle(newDeck());
  const hands = [[],[]];
  for(let i=0;i<7;i++){ hands[0].push(deck.pop()); hands[1].push(deck.pop()); }

  // top discard (avoid starting with 7 for smoothness)
  let top = deck.pop();
  while(top.rank === "7"){
    deck.unshift(top);
    shuffle(deck);
    top = deck.pop();
  }

  room.game = {
    started: true,
    deck,
    discard: [top],
    hands,
    currentSuit: top.suit,
    turn: 0,
    pendingSuitPick: null,
    drewThisTurn: false,
    winner: null
  };

  broadcastState(room);
}

function endTurn(g){
  g.turn = 1 - g.turn;
  g.drewThisTurn = false;
}

function checkWinner(room){
  const g = room.game;
  if(g.hands[0].length === 0) g.winner = 0;
  if(g.hands[1].length === 0) g.winner = 1;
  if(g.winner !== null){
    broadcast(room, {type:"win", winner: g.winner});
  }
}

function sanitizeGameFor(room, playerIndex){
  const g = room.game;
  if(!g) return null;
  const top = g.discard[g.discard.length-1];
  return {
    started: g.started,
    top,
    currentSuit: g.currentSuit,
    turn: g.turn,
    pendingSuitPick: g.pendingSuitPick,
    drewThisTurn: g.drewThisTurn,
    you: { index: playerIndex, hand: g.hands[playerIndex] },
    opp: {
      count: g.hands[1-playerIndex].length,
      name: room.clients.find(c=>c.playerIndex===1-playerIndex)?.name || "Diğer"
    },
    deckCount: g.deck.length,
    winner: g.winner
  };
}

function broadcastState(room){
  room.clients.forEach(c=>{
    send(c.ws, {
      type:"state",
      room: room.code,
      players: room.clients.map(x=>({name:x.name, index:x.playerIndex})),
      game: sanitizeGameFor(room, c.playerIndex),
      shared: room.shared
    });
  });
}

// ---- game actions ----
function handlePlay(room, playerIndex, cardId){
  const g = room.game;
  if(!g?.started) return;
  if(g.winner !== null) return;
  if(g.pendingSuitPick !== null) return;
  if(g.turn !== playerIndex) return;

  const hand = g.hands[playerIndex];
  const idx = hand.findIndex(c=>c.id === cardId);
  if(idx === -1) return;

  const card = hand[idx];
  const top = g.discard[g.discard.length-1];
  if(!isPlayable(card, top, g.currentSuit)) return;

  hand.splice(idx,1);
  g.discard.push(card);

  if(card.rank === "7"){
    g.pendingSuitPick = playerIndex; // must choose suit
  }else{
    g.currentSuit = card.suit;
    endTurn(g);
  }

  checkWinner(room);
  broadcastState(room);
}

function handlePickSuit(room, playerIndex, suit){
  const g = room.game;
  if(!g?.started) return;
  if(g.winner !== null) return;
  if(g.pendingSuitPick !== playerIndex) return;
  if(!SUITS.includes(suit)) return;

  g.currentSuit = suit;
  g.pendingSuitPick = null;
  endTurn(g);
  checkWinner(room);
  broadcastState(room);
}

function handleDraw(room, playerIndex){
  const g = room.game;
  if(!g?.started) return;
  if(g.winner !== null) return;
  if(g.pendingSuitPick !== null) return;
  if(g.turn !== playerIndex) return;
  if(g.drewThisTurn) return;

  if(g.deck.length === 0){
    const top = g.discard[g.discard.length-1];
    const rest = g.discard.slice(0, -1);
    g.discard = [top];
    g.deck = shuffle(rest);
  }
  const card = g.deck.pop();
  if(!card) return;

  g.hands[playerIndex].push(card);
  g.drewThisTurn = true;
  broadcastState(room);
}

function handlePass(room, playerIndex){
  const g = room.game;
  if(!g?.started) return;
  if(g.winner !== null) return;
  if(g.pendingSuitPick !== null) return;
  if(g.turn !== playerIndex) return;

  endTurn(g);
  broadcastState(room);
}

// ---- shared features ----
function addListItem(room, listType, text){
  const id = Date.now()+"-"+Math.random().toString(16).slice(2);
  room.shared.lists[listType].push({ id, text });
}
function removeListItem(room, listType, id){
  room.shared.lists[listType] = room.shared.lists[listType].filter(x=>x.id !== id);
}

function handleShared(room, playerIndex, payload){
  const { kind } = payload;

  if(kind === "setNextMeet"){
    const iso = (payload.iso || "").toString().trim();
    room.shared.nextMeetISO = iso || null;
    return broadcastState(room);
  }

  if(kind === "list"){
    const { listType, action, text, id } = payload;
    if(!["movies","places","watch"].includes(listType)) return;
    if(action === "add" && typeof text === "string" && text.trim()){
      addListItem(room, listType, text.trim());
      return broadcastState(room);
    }
    if(action === "remove" && typeof id === "string"){
      removeListItem(room, listType, id);
      return broadcastState(room);
    }
  }

  if(kind === "firsts"){
    const { action, title, text, date, id } = payload;
    if(action === "add" && title?.trim() && text?.trim()){
      room.shared.firsts.push({
        id: Date.now()+"-"+Math.random().toString(16).slice(2),
        title: title.trim(),
        text: text.trim(),
        date: (date || "").toString().trim() || null
      });
      return broadcastState(room);
    }
    if(action === "remove" && typeof id === "string"){
      room.shared.firsts = room.shared.firsts.filter(x=>x.id !== id);
      return broadcastState(room);
    }
  }

  if(kind === "checkin"){
    const { dateKey, mood, note } = payload;
    if(!dateKey) return;
    if(!room.shared.checkins[dateKey]) room.shared.checkins[dateKey] = {};
    room.shared.checkins[dateKey][playerIndex] = {
      mood: (mood||"").toString().slice(0,30),
      note: (note||"").toString().slice(0,180),
      ts: Date.now()
    };
    return broadcastState(room);
  }
}

// ---- WS wiring ----
wss.on("connection", (ws) => {
  let room = null;
  let playerIndex = null;

  ws.on("message", (raw) => {
    let msg;
    try{ msg = JSON.parse(raw.toString()); }catch{ return; }

    if(msg.type === "create"){
      const name = (msg.name || "Player").toString().slice(0,20);
      const code = randCode(5);
      room = ensureRoom(code);
      if(room.clients.length >= 2) return;

      playerIndex = 0;
      room.clients.push({ ws, name, playerIndex });
      send(ws, {type:"created", room: code, playerIndex});
      broadcastState(room);
      return;
    }

    if(msg.type === "join"){
      const code = (msg.room || "").toString().toUpperCase();
      const name = (msg.name || "Player").toString().slice(0,20);
      room = ensureRoom(code);
      if(room.clients.length >= 2){
        send(ws, {type:"error", message:"Oda dolu."});
        return;
      }
      playerIndex = room.clients.length;
      room.clients.push({ ws, name, playerIndex });
      send(ws, {type:"joined", room: code, playerIndex});

      // start game when both present
      if(room.clients.length === 2 && !room.game){
        startGame(room);
      }else{
        broadcastState(room);
      }
      return;
    }

    if(!room) return;

    if(msg.type === "play") return handlePlay(room, playerIndex, msg.cardId);
    if(msg.type === "draw") return handleDraw(room, playerIndex);
    if(msg.type === "pass") return handlePass(room, playerIndex);
    if(msg.type === "pickSuit") return handlePickSuit(room, playerIndex, msg.suit);
    if(msg.type === "restart"){
      if(room.clients.length === 2) startGame(room);
      return;
    }
    if(msg.type === "shared") return handleShared(room, playerIndex, msg);
  });

  ws.on("close", () => {
    if(room){
      room.clients = room.clients.filter(c => c.ws !== ws);
      if(room.clients.length === 0){
        rooms.delete(room.code);
      }else{
        // one left: reset game but keep shared stuff
        room.game = null;
        broadcastState(room);
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("Server running on http://localhost:" + PORT));
