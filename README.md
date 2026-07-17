# Nexus P2P: Decentralized Matching Engine & Real-Time Telemetry Mesh

A decentralized, high-concurrency peer-to-peer (P2P) matching engine and limit order book exchange. It utilizes standard WebSockets to construct a fully connected bi-directional network mesh, paired with a central observer sidecar that collects telemetry events and broadcasts them instantly to an interactive React + D3.js visual dashboard.

This project was built to demonstrate core distributed systems engineering concepts—specifically addressing race conditions, double-spend prevention, network packet deduplication, and wash-trading defenses in decentralized state environments.

---

## 🎬 Live Visualization Dashboard
Below is the system running under live P2P mock simulation mode, showing peer node connectivity, limit order packet broadcasts, real-time link states, and execution flashing.

![Nexus P2P Simulation Visualizer](artifacts/dashboard_demo.webp)

---

## ⚡ Core Distributed Systems Problems Solved

This codebase bypasses high-level wrappers and implements standard WebSockets (`ws`) directly to solve key distributed ledger anomalies. You can find detailed technical architectures documented directly inline inside the source files:

### 1. Concurrent Race Conditions & Double-Fills
*   **The Problem:** In a decentralized mesh, two remote peers (e.g. Peer A and Peer B) might concurrently try to execute a trade against the exact same resting order hosted on Peer C at the exact same microsecond.
*   **Our Solution (Lock-Authority Reservation Protocol):** 
    - The node that created the order acts as the absolute **Lock Authority** for that order.
    - When a peer matches a local order against a remote order, it must first send an RPC request `reserve_order` to the owner.
    - The owner node locks the quantity, deducts it from the available order book, and starts a **3000ms lease lease-timer**.
    - If the matching peer successfully commits the match, it sends a `commit_trade` RPC request, making the trade permanent.
    - If the matching peer fails or disconnects before sending a commit, the owner's lease timer expires, automatically rolling back the reserved quantity and restoring the order to the book.
    - Subsequent matching requests from other peers are safely rejected once the quantity is locked, preventing double-fills.

### 2. Idempotency & Replay Protection
*   **The Problem:** Due to mesh broadcasting, duplicate network packets of the same order broadcast can float around the network, resulting in duplicate order insertion or state ledger corruption.
*   **Our Solution:** Every message generated in the network is assigned a unique UUID (`rid`). All peers maintain a sliding-window message deduplication cache (`processedMessages`). Sockets check incoming message IDs against this cache and drop duplicates instantly. If a duplicate RPC request arrives, the node replays the cached response.

### 3. Self-Matching & Wash Trading Defenses
*   **The Problem:** A single entity or node might submit matching bids and asks to inflate volume figures (wash trading) or lock up network liquidity.
*   **Our Solution:** The matching engine contains in-engine validation checks (`order.owner === resting.owner`). If a node tries to match against itself, the incoming transaction is immediately dropped, a wash-trading event is triggered in telemetry, and a console warning is emitted.

---

## 🛠️ Technology Stack
- **P2P Backend:** Node.js, TypeScript, WebSockets (`ws`)
- **Telemetry observer:** WebSocket server router
- **Frontend Dashboard:** React, Vite, D3.js (Force Directed Simulation), HTML5 Canvas/SVG, Vanilla CSS

---

## 📂 Codebase Layout
- `src/backend/peer.ts`: Handles P2P server/client loops, scaled arithmetic in-memory orderbook, and double-fill locking protocols.
- `src/backend/visualizer_server.ts`: Aggregates peer events and streams them to dashboard clients. Includes a built-in mock simulation engine.
- `src/frontend/App.tsx`: Renders the React + D3 visualization, packet flights, flash nodes, and scrolling terminal streams.
- `scripts/start-all.js`: Cross-process orchestrator to launch a local multi-peer mesh with one command.

---

## 💻 Setup & Run Guidelines

### Prerequisites
Make sure you have **Node.js (v18+)** and **npm** installed.

### 1. Installation
Clone the repository and install the dependencies:
```bash
git clone https://github.com/<your-username>/nexus-p2p-matching-engine.git
cd nexus-p2p-matching-engine
npm install
```

### 2. Run the Mock Visualizer (Instant Preview)
To view the visualizer instantly with automated mock telemetry traffic (useful for LinkedIn demo recordings):
```bash
# Terminal 1: Start mock server
npm run visualizer:mock

# Terminal 2: Start Vite React server
npm run dev
```
Open [http://localhost:5173/](http://localhost:5173/) in your web browser. You will see 6 simulated nodes connecting, broadcasting orders, and executing matches.

### 3. Run the Real 5-Node P2P Mesh Cluster
To spin up a real cluster of 5 independent peer processes forming a full network mesh, the telemetry server, and the Vite server:
```bash
npm run dev:all
```
1. Open [http://localhost:5173/](http://localhost:5173/) to view the 5 floating mesh nodes.
2. In your terminal, you will see output from all 5 nodes. Open a terminal to interact directly with the CLI on any peer. For example:
   - Attach a command to Peer 10001:
     ```bash
     npx ts-node src/backend/peer.ts --port 10001
     ```
   - Type commands into the peer console:
     - `buy <price> <quantity>` - Place a buy order (e.g. `buy 150 2.5`)
     - `sell <price> <quantity>` - Place a sell order (e.g. `sell 152 4`)
     - `book` - Print local order book state
     - `peers` - Print active connected mesh sockets
     - `help` - Show help menu
3. Watch the green and red order packets travel along the links and flash when trades commit!

---

## 🛡️ Hardening for Production (The Production Roadmap)
To scale this proof-of-concept into a resilient, production-ready distributed financial trading network, the following architectural upgrades would be required:

1.  **State Replication Consensus (Raft / PBFT):**
    - *POC Limitation:* State hash synchronization in heartbeats is best-effort. 
    - *Production Upgrade:* Replace best-effort broadcasts with a consensus protocol like Raft or Practical Byzantine Fault Tolerance (PBFT). Transactions must be ordered sequentially in a replicated log, establishing a deterministic, cluster-wide sequence of execution before matches are committed.
2.  **Transport Encryption & Authentication (mTLS):**
    - *POC Limitation:* Sockets are plain unencrypted WebSockets (`ws://`) and accept connections from arbitrary local addresses.
    - *Production Upgrade:* Mandate secure WebSockets (`wss://`) with mutually authenticated TLS (mTLS). Sockets must present certificates signed by a trusted internal CA to authenticate the identity of network peers.
3.  **Cryptographic Transaction Signatures:**
    - *POC Limitation:* Orders are plain JSON payloads trusted upon arrival.
    - *Production Upgrade:* Require all nodes to sign submitted order payloads using asymmetric cryptography (e.g., Ed25519). Peers must verify the signature of the order creator before executing or inserting it, preventing message tampering and spoofing.
4.  **Persistent Storage Engines (RocksDB / SQLite):**
    - *POC Limitation:* Order book state and transaction history are kept purely in-memory. A crash destroys the book.
    - *Production Upgrade:* Back state changes with an embedded LSM-tree key-value store (like RocksDB) or a fast local journal (like SQLite WAL). Orders must write to a Write-Ahead Log (WAL) before execution to guarantee recovery durability.
5.  **Accounts & Margin Engine Integration:**
    - *POC Limitation:* Nodes trade infinitely without validating user balances or asset positions.
    - *Production Upgrade:* Introduce a local collateral-locking state. Incoming orders must validate against an ledger of accounts, ensuring users have sufficient balances of quote or base assets to prevent default risk before matching.

---

## 📬 Let's Connect!
This project is built as a showcase of distributed systems capabilities. If you have any questions, suggestions, or want to discuss decentralized architecture design:

- **LinkedIn:** [Reach out to my LinkedIn page](https://www.linkedin.com/in/trivedijaina/)
- **Email:** [jaina.tech1998@gmail.com](mailto:jaina.tech1998@gmail.com)

Feel free to open an issue or submit a pull request!
