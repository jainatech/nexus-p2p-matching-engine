import React, { useState, useEffect, useRef } from 'react';
import * as d3 from 'd3';
import { 
  Activity, 
  Network, 
  Database, 
  TrendingUp, 
  Zap, 
  AlertTriangle, 
  Globe, 
  Server, 
  CheckCircle2, 
  Clock 
} from 'lucide-react';

// Types

interface GraphNode extends d3.SimulationNodeDatum {
  id: string; // Address like "127.0.0.1:10001"
  label: string; // Port like "10001"
}

interface GraphLink extends d3.SimulationLinkDatum<GraphNode> {
  source: string;
  target: string;
}

interface TelemetryEvent {
  event: string;
  node: string;
  port: number;
  timestamp: number;
  data: any;
}

interface Order {
  id: string;
  type: 'BUY' | 'SELL';
  price: number;
  quantity: number;
  owner: string;
}

interface Trade {
  id: string;
  bidOwner: string;
  askOwner: string;
  price: number;
  quantity: number;
  timestamp: number;
}

interface Packet {
  id: string;
  sourceId: string;
  targetId: string;
  type: 'buy' | 'sell' | 'trade';
  progress: number; // 0 to 1
}

// Component

export default function App() {
  const [isConnected, setIsConnected] = useState(false);
  const [isMock, setIsMock] = useState(false);
  
  // Data lists
  const [nodes, setNodes] = useState<GraphNode[]>([]);
  const [links, setLinks] = useState<GraphLink[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [flashingNodes, setFlashingNodes] = useState<Set<string>>(new Set());

  // Packet animation state
  const [packets, setPackets] = useState<Packet[]>([]);

  // Refs for tracking simulation elements
  const containerRef = useRef<HTMLDivElement>(null);
  const d3NodesRef = useRef<GraphNode[]>([]);
  const d3LinksRef = useRef<GraphLink[]>([]);
  const draggedNodeRef = useRef<GraphNode | null>(null);
  const animationFrameId = useRef<number | null>(null);

  // Force re-renders for D3 movements
  const [, setTick] = useState(0);

  // Stats
  const [stats, setStats] = useState({
    activePeersCount: 0,
    activeLinksCount: 0,
    totalOrdersPlaced: 0,
    totalTradesExecuted: 0,
    washTradesPrevented: 0
  });

  // Sync D3 reference variables to state
  useEffect(() => {
    d3NodesRef.current = nodes;
  }, [nodes]);

  useEffect(() => {
    d3LinksRef.current = links;
  }, [links]);

    // Telemetry WebSocket Connection
  
  useEffect(() => {
    const ws = new WebSocket(`ws://${window.location.hostname}:8000/dashboard`);

    ws.onopen = () => {
      setIsConnected(true);
      addLog('INFO', 'Connected to Telemetry Hub. Listening for network events...');
    };

    ws.onmessage = (eventMsg) => {
      try {
        const payload = JSON.parse(eventMsg.data);
        handleTelemetryMessage(payload);
      } catch (err: any) {
        addLog('ERROR', `Parsing event error: ${err.message}`);
      }
    };

    ws.onclose = () => {
      setIsConnected(false);
      addLog('WARN', 'Disconnected from Telemetry Hub. Attempting reconnection...');
    };

    return () => {
      ws.close();
    };
  }, []);

  const addLog = (type: string, message: string) => {
    const time = new Date().toLocaleTimeString();
    const formatted = `[${time}] [${type}] ${message}`;
    setLogs(prev => [formatted, ...prev].slice(0, 100));
  };

  const handleTelemetryMessage = (message: any) => {
    const { event, node, port, data, timestamp } = message;

    // Detect if we received mock simulation data
    if (node?.includes('mock') || (event === 'SNAPSHOT_SYNC' && data.peers.some((p: string) => p.includes('10001')) && !isConnected)) {
      setIsMock(true);
    } else {
      setIsMock(false);
    }

    switch (event) {
      case 'SNAPSHOT_SYNC': {
        // Hydrate from visualizer server cache
        const initialPeers = data.peers as string[];
        const initialLinks = data.links as { source: string, target: string }[];
        
        const newNodes = initialPeers.map(p => ({
          id: p,
          label: p.split(':')[1] || p,
          x: Math.random() * 400 + 100,
          y: Math.random() * 300 + 100
        }));

        setNodes(newNodes);
        setLinks(initialLinks.map(l => ({
          source: l.source,
          target: l.target
        })));

        setStats(prev => ({
          ...prev,
          activePeersCount: initialPeers.length,
          activeLinksCount: initialLinks.length
        }));

        if (data.recentEvents) {
          data.recentEvents.forEach((ev: any) => {
            const time = new Date(ev.timestamp).toLocaleTimeString();
            addLog(ev.event, `[Cached] Node :${ev.port} emitted event.`);
          });
        }
        break;
      }

      case 'PEER_CONNECTED': {
        const peerPort = port;
        const targetAddress = data.peerAddress; // bi-directional node A -> node B

        // Add node if not exists
        setNodes(prev => {
          if (prev.some(n => n.id === node)) return prev;
          addLog('INFO', `Peer :${peerPort} (${node}) initialized and online.`);
          return [...prev, {
            id: node,
            label: peerPort.toString(),
            x: Math.random() * 400 + 100,
            y: Math.random() * 300 + 100
          }];
        });

        // Add link if handshake completed
        if (targetAddress) {
          setLinks(prev => {
            const exists = prev.some(l => 
              (l.source === node && l.target === targetAddress) || 
              (l.source === targetAddress && l.target === node)
            );
            if (exists) return prev;
            addLog('LINK', `P2P Network Mesh: Connected link established between :${peerPort} and :${targetAddress.split(':')[1]}`);
            return [...prev, { source: node, target: targetAddress }];
          });
        }

        setStats(prev => ({
          ...prev,
          activePeersCount: d3NodesRef.current.length + 1,
          activeLinksCount: d3LinksRef.current.length + 1
        }));
        break;
      }

      case 'PEER_DISCONNECTED': {
        const peerPort = port;
        const targetAddress = data.peerAddress;

        if (targetAddress) {
          // Remove specific link
          setLinks(prev => prev.filter(l => 
            !((l.source === node && l.target === targetAddress) || 
              (l.source === targetAddress && l.target === node))
          ));
          addLog('LINK', `P2P Link severed between :${peerPort} and :${targetAddress.split(':')[1]}`);
        } else {
          // Remove node entirely and all its links
          setNodes(prev => prev.filter(n => n.id !== node));
          setLinks(prev => prev.filter(l => l.source !== node && l.target !== node));
          addLog('WARN', `Peer :${peerPort} went offline.`);
        }

        setStats(prev => ({
          ...prev,
          activePeersCount: Math.max(0, d3NodesRef.current.length - 1),
          activeLinksCount: Math.max(0, d3LinksRef.current.length - 1)
        }));
        break;
      }

      case 'ORDER_PLACED': {
        const order: Order = {
          id: data.orderId,
          type: data.type,
          price: data.price,
          quantity: data.quantity,
          owner: data.owner
        };

        setOrders(prev => [order, ...prev]);
        setStats(prev => ({ ...prev, totalOrdersPlaced: prev.totalOrdersPlaced + 1 }));
        addLog('ORDER', `Limit ${order.type} Order submitted on :${port}: ${order.quantity} units @ $${order.price}`);

        // Trigger packet animations to all other connected peers
        const targetNodes = d3NodesRef.current.filter(n => n.id !== node);
        const newPackets = targetNodes.map(target => ({
          id: `${data.orderId}-${target.id}-${Math.random()}`,
          sourceId: node,
          targetId: target.id,
          type: order.type.toLowerCase() as 'buy' | 'sell',
          progress: 0
        }));

        setPackets(prev => [...prev, ...newPackets]);
        break;
      }

      case 'TRADE_EXECUTED': {
        const trade: Trade = {
          id: data.tradeId,
          bidOwner: data.bidOwner,
          askOwner: data.askOwner,
          price: data.price,
          quantity: data.quantity,
          timestamp: data.timestamp
        };

        setTrades(prev => [trade, ...prev].slice(0, 50));
        setStats(prev => ({ ...prev, totalTradesExecuted: prev.totalTradesExecuted + 1 }));
        
        const bidPort = data.bidOwner.split(':')[1] || '???';
        const askPort = data.askOwner.split(':')[1] || '???';
        addLog('TRADE', `MATCH SUCCESSFUL: :${bidPort} (Buyer) matched :${askPort} (Seller) | ${trade.quantity} units @ $${trade.price}`);

        // Trigger visual flash highlight on executing nodes
        setFlashingNodes(prev => {
          const next = new Set(prev);
          next.add(data.bidOwner);
          next.add(data.askOwner);
          return next;
        });

        setTimeout(() => {
          setFlashingNodes(prev => {
            const next = new Set(prev);
            next.delete(data.bidOwner);
            next.delete(data.askOwner);
            return next;
          });
        }, 1000);

        // Deduct quantities from our visual orderbook
        setOrders(prev => {
          return prev.map(o => {
            if (o.id === data.bidId) {
              return { ...o, quantity: o.quantity - trade.quantity };
            }
            if (o.id === data.askId) {
              return { ...o, quantity: o.quantity - trade.quantity };
            }
            return o;
          }).filter(o => o.quantity > 0.0001);
        });

        // Trigger packet flight between matching counterparties
        const tradePacket: Packet = {
          id: `${data.tradeId}-${Math.random()}`,
          sourceId: data.bidOwner,
          targetId: data.askOwner,
          type: 'trade',
          progress: 0
        };
        setPackets(prev => [...prev, tradePacket]);
        break;
      }

      case 'WASH_BLOCK': {
        const washPort = port;
        setStats(prev => ({ ...prev, washTradesPrevented: prev.washTradesPrevented + 1 }));
        addLog('WASH', `Self-Match Prevention Blocked Order ${data.orderId.slice(0, 8)} on node :${washPort}. Rejected wash trade.`);
        break;
      }
    }
  };

    // D3 Force Layout
  
  useEffect(() => {
    if (nodes.length === 0) return;

    const width = containerRef.current?.clientWidth || 800;
    const height = containerRef.current?.clientHeight || 500;

    const simulation = d3.forceSimulation<GraphNode>(nodes)
      .force('charge', d3.forceManyBody().strength(-700))
      .force('link', d3.forceLink<GraphNode, GraphLink>(links)
        .id(d => d.id)
        .distance(240)
      )
      .force('center', d3.forceCenter(width / 2, height / 2))
      .on('tick', () => {
        // Trigger React state redraw on physics ticks
        setTick(t => t + 1);
      });

    return () => {
      simulation.stop();
    };
  }, [nodes, links]);

    // Packet Animations
  
  useEffect(() => {
    const animate = () => {
      setPackets(prev => {
        const updated = prev.map(p => ({
          ...p,
          progress: p.progress + 0.02 // traverse path in 50 frames
        }));
        const active = updated.filter(p => p.progress <= 1);
        return active;
      });
      animationFrameId.current = requestAnimationFrame(animate);
    };

    animationFrameId.current = requestAnimationFrame(animate);

    return () => {
      if (animationFrameId.current) {
        cancelAnimationFrame(animationFrameId.current);
      }
    };
  }, []);

    // Node Drag Handlers
  
  const handleMouseDown = (e: React.MouseEvent, node: GraphNode) => {
    e.preventDefault();
    draggedNodeRef.current = node;
    node.fx = node.x;
    node.fy = node.y;
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!draggedNodeRef.current || !containerRef.current) return;

    const rect = containerRef.current.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    draggedNodeRef.current.fx = mouseX;
    draggedNodeRef.current.fy = mouseY;
    draggedNodeRef.current.x = mouseX;
    draggedNodeRef.current.y = mouseY;
  };

  const handleMouseUp = () => {
    if (!draggedNodeRef.current) return;
    draggedNodeRef.current.fx = null;
    draggedNodeRef.current.fy = null;
    draggedNodeRef.current = null;
  };

    // SVG Helpers
  
  const findNodeCoords = (id: string) => {
    const nodeObj = nodes.find(n => n.id === id);
    return nodeObj ? { x: nodeObj.x || 0, y: nodeObj.y || 0 } : { x: 0, y: 0 };
  };

  // Group orders into bids/asks table
  const bids = orders.filter(o => o.type === 'BUY');
  const asks = orders.filter(o => o.type === 'SELL');

  // Group bids and asks by price to display clean aggregated level state
  const aggregatedBids = Object.values(
    bids.reduce((acc: any, curr) => {
      if (!acc[curr.price]) acc[curr.price] = { price: curr.price, quantity: 0, orders: 0 };
      acc[curr.price].quantity += curr.quantity;
      acc[curr.price].orders += 1;
      return acc;
    }, {})
  ).sort((a: any, b: any) => b.price - a.price) as any[];

  const aggregatedAsks = Object.values(
    asks.reduce((acc: any, curr) => {
      if (!acc[curr.price]) acc[curr.price] = { price: curr.price, quantity: 0, orders: 0 };
      acc[curr.price].quantity += curr.quantity;
      acc[curr.price].orders += 1;
      return acc;
    }, {})
  ).sort((a: any, b: any) => a.price - b.price) as any[];

  return (
    <div className="app-container">
      {/* Top Header bar */}
      <header className="app-header">
        <div className="brand-section">
          <Network className="logo-icon" size={24} />
          <h1 className="brand-title">P2P Decentralized Match Visualizer</h1>
          <span className="brand-badge">PROTOTYPE POC</span>
        </div>

        <div className="header-status">
          <span className={`status-dot ${!isConnected ? 'disconnected' : isMock ? 'mock' : ''}`} />
          <span>
            {!isConnected 
              ? 'Offline' 
              : isMock 
                ? 'Mock Simulation Mode' 
                : 'Connected to P2P Telemetry Hub'}
          </span>
        </div>
      </header>

      {/* Main Content Grid */}
      <div className="dashboard-grid">
        {/* Left Side: Topology Visualizer */}
        <div 
          className="canvas-panel"
          ref={containerRef}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
        >
          {/* Dashboard overlay details */}
          <div className="canvas-overlay-banner">
            <div className="canvas-title" style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--color-cyan)', fontWeight: 600 }}>
              <Globe className="logo-icon" size={16} />
              <span>Decentralized Node Topology Link State</span>
            </div>
          </div>
          {/* Visual Legend overlay */}
          <div className="canvas-overlay-legend" style={{
            position: 'absolute',
            bottom: '16px',
            left: '16px',
            background: 'rgba(13, 19, 29, 0.85)',
            border: '1px solid var(--border-color)',
            borderRadius: '8px',
            padding: '12px 16px',
            backdropFilter: 'blur(8px)',
            zIndex: 5,
            fontSize: '12px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            boxShadow: '0 4px 15px rgba(0,0,0,0.5)',
            width: '260px'
          }}>
            <div style={{ color: 'var(--color-cyan)', fontWeight: 600, borderBottom: '1px solid var(--border-color)', paddingBottom: '4px', marginBottom: '4px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
              Visualization Legend
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '14px', height: '14px', borderRadius: '50%', border: '2px solid var(--color-cyan)', background: '#0e1726' }}></div>
              <span>Active P2P Peer Node</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '14px', height: '14px', borderRadius: '50%', border: '2px solid #ffffff', background: '#ffffff', boxShadow: '0 0 8px #ffffff' }}></div>
              <span>Trade Execution Flash</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '20px', borderTop: '2px dashed var(--color-purple)' }}></div>
              <span>P2P WebSocket Link</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '8px', height: '8px', borderRadius: '50%', background: 'var(--color-emerald)', boxShadow: 'var(--glow-emerald)' }}></div>
              <span>Buy Order Broadcast Packet</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '8px', height: '8px', borderRadius: '50%', background: 'var(--color-rose)', boxShadow: 'var(--glow-rose)' }}></div>
              <span>Sell Order Broadcast Packet</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '10px', height: '10px', borderRadius: '50%', background: '#fbbf24', boxShadow: '0 0 6px #fbbf24' }}></div>
              <span>Trade Execution Packet</span>
            </div>
          </div>

          <svg width="100%" height="100%" style={{ overflow: 'visible' }}>
            {/* Draw Links */}
            {links.map((link: any, idx) => {
              const sourceNode = findNodeCoords(typeof link.source === 'object' ? link.source.id : link.source);
              const targetNode = findNodeCoords(typeof link.target === 'object' ? link.target.id : link.target);
              return (
                <line
                  key={`link-${idx}`}
                  className="svg-link-line active"
                  x1={sourceNode.x}
                  y1={sourceNode.y}
                  x2={targetNode.x}
                  y2={targetNode.y}
                />
              );
            })}

            {/* Draw Flying Telemetry Packets */}
            {packets.map((p) => {
              const sourceCoords = findNodeCoords(p.sourceId);
              const targetCoords = findNodeCoords(p.targetId);
              const packetX = sourceCoords.x + (targetCoords.x - sourceCoords.x) * p.progress;
              const packetY = sourceCoords.y + (targetCoords.y - sourceCoords.y) * p.progress;

              return (
                <circle
                  key={p.id}
                  className={`svg-packet-dot ${p.type}`}
                  cx={packetX}
                  cy={packetY}
                  r={p.type === 'trade' ? 8 : 5}
                />
              );
            })}

            {/* Draw Nodes */}
            {nodes.map((node) => {
              const isFlashing = flashingNodes.has(node.id);
              return (
                <g 
                  key={node.id}
                  transform={`translate(${node.x || 0}, ${node.y || 0})`}
                  onMouseDown={(e) => handleMouseDown(e, node)}
                  style={{ cursor: 'grab' }}
                >
                  {/* Outer Pulsing Aura */}
                  <circle
                    r={26}
                    fill="none"
                    stroke={isFlashing ? '#ffffff' : 'rgba(6, 182, 212, 0.4)'}
                    strokeWidth={isFlashing ? 3 : 1}
                    className="svg-node-glow"
                    style={{
                      transition: 'all 0.3s ease',
                      animation: isFlashing ? 'flash-active 0.8s ease-out' : 'pulse-glow 3s infinite'
                    }}
                  />
                  {/* Core Node circle */}
                  <circle
                    className={`svg-node-circle ${isFlashing ? 'active' : ''}`}
                    r={18}
                    fill={isFlashing ? '#ffffff' : '#0e1726'}
                    stroke={isFlashing ? '#f59e0b' : '#06b6d4'}
                    strokeWidth={2}
                  />
                  {/* Label (Port #) */}
                  <text
                    textAnchor="middle"
                    dy=".3em"
                    fill={isFlashing ? '#000000' : '#e5e7eb'}
                    fontWeight="bold"
                    fontSize="11px"
                    fontFamily="monospace"
                  >
                    {node.label}
                  </text>
                  
                  {/* Subtitle label */}
                  <text
                    textAnchor="middle"
                    y={38}
                    fill="rgba(255, 255, 255, 0.4)"
                    fontSize="9px"
                  >
                    Peer Address: {node.id.split(':')[0]}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        {/* Right Side: Information Panels */}
        <div className="sidebar-panel">
          {/* Stats Summary Widget */}
          <div className="panel-card">
            <h2 className="panel-card-title">
              <span>Telemetry Hub State</span>
              <Activity size={16} />
            </h2>
            <div className="stats-grid">
              <div className="stat-item">
                <span className="stat-label">Active Nodes</span>
                <span className="stat-val cyan">{stats.activePeersCount}</span>
              </div>
              <div className="stat-item">
                <span className="stat-label">WebSocket Links</span>
                <span className="stat-val cyan">{stats.activeLinksCount}</span>
              </div>
              <div className="stat-item">
                <span className="stat-label">Orders Submitted</span>
                <span className="stat-val emerald">{stats.totalOrdersPlaced}</span>
              </div>
              <div className="stat-item">
                <span className="stat-label">Trades Cleared</span>
                <span className="stat-val emerald">{stats.totalTradesExecuted}</span>
              </div>
            </div>
            
            {stats.washTradesPrevented > 0 && (
              <div 
                style={{ 
                  marginTop: '12px', 
                  padding: '8px', 
                  borderRadius: '6px', 
                  background: 'rgba(244,63,94,0.1)', 
                  border: '1px solid var(--color-rose)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  fontSize: '12px',
                  color: '#fda4af'
                }}
              >
                <AlertTriangle size={16} className="logo-icon" style={{ stroke: 'var(--color-rose)' }} />
                <span>Wash Trading Defended: {stats.washTradesPrevented} transactions canceled.</span>
              </div>
            )}
          </div>

          {/* Aggregated Order Book Widget */}
          <div className="panel-card">
            <h2 className="panel-card-title">
              <span>Aggregated Order Book</span>
              <Database size={16} />
            </h2>
            <div className="book-container">
              <div>
                <h3 className="book-column-title">Bids (Buys)</h3>
                <div className="book-list">
                  {aggregatedBids.length === 0 ? (
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)', textAlign: 'center', padding: '8px' }}>Empty</div>
                  ) : (
                    aggregatedBids.map((b, idx) => (
                      <div className="book-row bid" key={`bid-${idx}`}>
                        <span>${b.price.toFixed(2)}</span>
                        <span>Qty: {b.quantity.toFixed(1)}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
              <div>
                <h3 className="book-column-title">Asks (Sells)</h3>
                <div className="book-list">
                  {aggregatedAsks.length === 0 ? (
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)', textAlign: 'center', padding: '8px' }}>Empty</div>
                  ) : (
                    aggregatedAsks.map((a, idx) => (
                      <div className="book-row ask" key={`ask-${idx}`}>
                        <span>${a.price.toFixed(2)}</span>
                        <span>Qty: {a.quantity.toFixed(1)}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Scrolling Telemetry Terminal Widget */}
          <div className="panel-card terminal-card">
            <h2 className="panel-card-title">
              <span>Telemetry Streams</span>
              <Server size={16} />
            </h2>
            <div className="terminal-body">
              {logs.length === 0 ? (
                <div style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>Listening for remote events...</div>
              ) : (
                logs.map((log, idx) => {
                  let tagClass = 'info';
                  let cleanText = log;

                  if (log.includes('[ORDER]')) { tagClass = 'order'; }
                  else if (log.includes('[TRADE_EXECUTED]') || log.includes('[TRADE]')) { tagClass = 'trade'; }
                  else if (log.includes('[WASH_BLOCK]') || log.includes('[WASH]')) { tagClass = 'wash'; }

                  return (
                    <div className="terminal-line" key={idx}>
                      <span className="terminal-tag info">{tagClass.toUpperCase()}</span>
                      <span style={{ color: '#fff' }}>{log.substring(log.indexOf(']') + 2)}</span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
