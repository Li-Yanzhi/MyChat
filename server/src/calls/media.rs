use super::*;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::{Instant, interval, timeout, timeout_at};

const MEETING_LIMIT: u8 = 9;

pub(super) struct Peer {
    uid: String,
    session: String,
    key: String,
    media: mpsc::Sender<Message>,
    controls: mpsc::Sender<Message>,
    closing: watch::Sender<bool>,
}

struct Outbox {
    media: mpsc::Receiver<Message>,
    controls: mpsc::Receiver<Message>,
    closing: watch::Receiver<bool>,
}

impl Peer {
    fn new(uid: String, session: String, meeting: bool) -> (Self, Outbox) {
        let (media, packets) = mpsc::channel(if meeting { 32 } else { 10 });
        let (controls, rosters) = mpsc::channel(10);
        let (closing, stop) = watch::channel(false);
        (
            Self {
                uid,
                session,
                key: String::new(),
                media,
                controls,
                closing,
            },
            Outbox {
                media: packets,
                controls: rosters,
                closing: stop,
            },
        )
    }

    fn close(&self) {
        self.closing.send_replace(true);
    }

    fn send(&self, packet: Message) {
        if !*self.closing.borrow() {
            let _ = self.media.try_send(packet);
        }
    }
}

impl App {
    fn meeting_leader(&self, id: &str, peer: &Peer) -> Option<&str> {
        let index = chat(&self.db, &peer.uid, id)?;
        let leader = s(&self.db["chats"][index], "leader");
        (!leader.is_empty() && self.valid_session(&peer.uid, &peer.session)).then_some(leader)
    }

    fn broadcast_meeting(&mut self, id: &str) {
        let room = &self.calls.meetings[id];
        let roster: Value = room
            .iter()
            .map(|(id, peer)| json!({"id":id, "uid":peer.uid, "key":peer.key}))
            .collect();
        let message = Message::Text(roster.to_string().into());
        for peer in room.values() {
            // Dropping media is fine; missing a roster would misroute subsequent packets.
            if peer.controls.try_send(message.clone()).is_err() {
                peer.close();
            }
        }
        self.bump();
    }
}

enum Seat {
    Relay(usize),
    Meeting(u8),
}

struct Connection {
    app: Shared,
    room: String,
    peer: Arc<Peer>,
    seat: Seat,
}

impl Connection {
    fn relay(app: Shared, room: String, peer: Peer) -> ApiResult<Self> {
        let denied = || err(403, "通话不可用");
        let mut state = app.lock().unwrap();
        let pair = state.calls.pairs.get(&room).ok_or_else(denied)?;
        let side = pair.side(&peer.uid).ok_or_else(denied)?;
        if !pair.accepted()
            || pair.sessions[side].as_ref() != Some(&peer.session)
            || !friends(&state.db, &pair.users[0], &pair.users[1])
            || !state.valid_session(&peer.uid, &peer.session)
        {
            return Err(denied());
        }
        let seats = state
            .calls
            .pairs
            .get_mut(&room)
            .unwrap()
            .relay
            .as_mut()
            .ok_or_else(denied)?;
        if seats[side].is_some() {
            return Err(denied());
        }
        let peer = Arc::new(peer);
        seats[side] = Some(peer.clone());
        drop(state);
        Ok(Self {
            app,
            room,
            peer,
            seat: Seat::Relay(side),
        })
    }

    fn meeting(app: Shared, room: String, peer: Peer) -> Option<Self> {
        let mut state = app.lock().unwrap();
        state.meeting_leader(&room, &peer)?;
        let members = state.calls.meetings.entry(room.clone()).or_default();
        if members.values().any(|member| member.uid == peer.uid) {
            return None;
        }
        let id = (1..=MEETING_LIMIT).find(|id| !members.contains_key(id))?;
        let peer = Arc::new(peer);
        members.insert(id, peer.clone());
        state.broadcast_meeting(&room);
        drop(state);
        Some(Self {
            app,
            room,
            peer,
            seat: Seat::Meeting(id),
        })
    }

    fn active(&self, state: &App) -> bool {
        match self.seat {
            Seat::Meeting(_) => state.meeting_leader(&self.room, &self.peer).is_some(),
            Seat::Relay(side) => {
                state
                    .calls
                    .pairs
                    .get(&self.room)
                    .and_then(|pair| pair.relay.as_ref())
                    .and_then(|seats| seats[side].as_ref())
                    .is_some_and(|current| Arc::ptr_eq(&self.peer, current))
                    && state.valid_session(&self.peer.uid, &self.peer.session)
            }
        }
    }

    fn forward(&self, msg: Message) -> bool {
        let state = self.app.lock().unwrap();
        if *self.peer.closing.borrow() {
            return false;
        }
        match self.seat {
            Seat::Relay(side) => {
                if !matches!(&msg, Message::Binary(data) if data.len() >= 29)
                    || !self.active(&state)
                {
                    return false;
                }
                let seats = state.calls.pairs[&self.room].relay.as_ref().unwrap();
                if let Some(target) = &seats[1 - side]
                    && state.valid_session(&target.uid, &target.session)
                {
                    target.send(msg);
                }
            }
            Seat::Meeting(id) => {
                let Some(leader) = state.meeting_leader(&self.room, &self.peer) else {
                    return false;
                };
                let members = &state.calls.meetings[&self.room];
                match msg {
                    Message::Binary(data) if data.len() > 29 => {
                        if data[0] != id
                            && let Some(target) = members.get(&data[0])
                            && state.meeting_leader(&self.room, target).is_some()
                        {
                            let mut packet = data.to_vec();
                            packet[0] = id;
                            target.send(Message::Binary(packet.into()));
                        }
                    }
                    Message::Text(text) if leader == self.peer.uid => {
                        if let Some((end, remove)) = meeting_control(&text) {
                            for (&member_id, member) in members {
                                if end || member_id == remove {
                                    member.close();
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        true
    }

    async fn stream(&self, socket: WebSocket, mut outbox: Outbox) {
        let meeting = matches!(self.seat, Seat::Meeting(_));
        let (mut sink, mut source) = socket.split();
        let read = async {
            let mut window = Instant::now();
            let mut deadline = window + Duration::from_secs(if meeting { 25 } else { 18 });
            let (mut bytes, mut frames) = (0, 0);
            while let Ok(Some(Ok(msg))) = timeout_at(deadline, source.next()).await {
                let time = Instant::now();
                let size = match &msg {
                    Message::Close(_) => break,
                    Message::Ping(_) => continue,
                    Message::Pong(_) => {
                        if meeting {
                            deadline = time + Duration::from_secs(25);
                        }
                        continue;
                    }
                    Message::Text(text) => text.len(),
                    Message::Binary(data) => data.len(),
                };
                if !meeting {
                    deadline = time + Duration::from_secs(18);
                }
                if time.duration_since(window) >= Duration::from_secs(1) {
                    window = time;
                    bytes = 0;
                    frames = 0;
                }
                bytes += size;
                frames += 1;
                let too_fast = if meeting {
                    bytes > 5 << 20
                } else {
                    bytes > 768 << 10 || frames > 180
                };
                if too_fast || !self.forward(msg) {
                    break;
                }
            }
        };
        let write = async {
            let mut timer = interval(Duration::from_secs(if meeting { 5 } else { 1 }));
            let limit = Duration::from_secs(if meeting { 7 } else { 3 });
            timer.tick().await;
            loop {
                let packet = tokio::select! {
                    biased;
                    _ = outbox.closing.changed() => break,
                    _ = timer.tick() => {
                        if !self.active(&self.app.lock().unwrap()) {
                            break;
                        }
                        if !meeting { continue; }
                        Message::Ping(Default::default())
                    }
                    Some(roster) = outbox.controls.recv() => roster,
                    Some(data) = outbox.media.recv() => data,
                };
                if !matches!(timeout(limit, sink.send(packet)).await, Ok(Ok(()))) {
                    break;
                }
            }
        };
        tokio::select! { _ = read => {}, _ = write => {} }
        let close = Message::Close(Some(CloseFrame {
            code: 1000,
            reason: "".into(),
        }));
        let _ = timeout(Duration::from_secs(1), sink.send(close)).await;
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        let mut state = self.app.lock().unwrap();
        match self.seat {
            Seat::Relay(side) => {
                // The call ID may have been reused while this socket was shutting down.
                if let Some(seats) = state
                    .calls
                    .pairs
                    .get_mut(&self.room)
                    .and_then(|pair| pair.relay.as_mut())
                    && seats[side]
                        .as_ref()
                        .is_some_and(|peer| Arc::ptr_eq(peer, &self.peer))
                {
                    seats[side] = None;
                }
            }
            Seat::Meeting(id) => {
                let members = state.calls.meetings.get_mut(&self.room).unwrap();
                members.remove(&id);
                if members.is_empty() {
                    state.calls.meetings.remove(&self.room);
                    state.bump();
                } else {
                    state.broadcast_meeting(&self.room);
                }
            }
        }
    }
}

fn meeting_control(text: &str) -> Option<(bool, u8)> {
    let command: Value = serde_json::from_str(text).ok()?;
    let (mut end, mut remove) = (false, 0);
    for (name, value) in command.as_object()? {
        if name.eq_ignore_ascii_case("end") {
            end = value.as_bool()?;
        } else if name.eq_ignore_ascii_case("remove") {
            remove = u8::try_from(value.as_u64()?).ok()?;
        }
    }
    Some((end, remove))
}

async fn meeting_hello(socket: &mut WebSocket) -> Option<String> {
    let hello: Value = loop {
        match socket.recv().await?.ok()? {
            Message::Text(text) => break serde_json::from_str(&text).ok()?,
            Message::Binary(data) => break serde_json::from_slice(&data).ok()?,
            Message::Close(_) => return None,
            _ => continue,
        }
    };
    let key = hello
        .as_object()?
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("key"))?
        .1
        .as_str()?;
    (32..=512).contains(&key.len()).then(|| key.to_owned())
}

pub(crate) async fn websocket(
    app: Shared,
    uid: String,
    session: String,
    action: &str,
    query: HashMap<String, String>,
    ws: WebSocketUpgrade,
) -> ApiResult<Response> {
    let meeting = action == "meeting";
    let (mut peer, outbox) = Peer::new(uid, session, meeting);
    let limit = if meeting { 64 << 10 } else { 96 << 10 };
    let ws = ws.max_frame_size(limit).max_message_size(limit);
    let (send, socket) = oneshot::channel::<WebSocket>();
    if meeting {
        let room = query.get("chat").cloned().unwrap_or_default();
        if app.lock().unwrap().meeting_leader(&room, &peer).is_none() {
            return Err(err(403, "仅限群成员"));
        }
        tokio::spawn(async move {
            let Ok(Ok(mut socket)) = timeout(Duration::from_secs(5), socket).await else {
                return;
            };
            let Ok(Some(key)) = timeout(Duration::from_secs(8), meeting_hello(&mut socket)).await
            else {
                return;
            };
            peer.key = key;
            if let Some(connection) = Connection::meeting(app, room, peer) {
                connection.stream(socket, outbox).await;
            }
        });
    } else if action == "relay" {
        let room = query.get("call").cloned().unwrap_or_default();
        let connection = Connection::relay(app, room, peer)?;
        tokio::spawn(async move {
            if let Ok(Ok(socket)) = timeout(Duration::from_secs(5), socket).await {
                connection.stream(socket, outbox).await;
            }
        });
    } else {
        return Err(err(404, "接口不存在"));
    }
    Ok(ws.on_upgrade(move |socket| async move {
        let _ = send.send(socket);
    }))
}
