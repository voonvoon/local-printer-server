// Using the SerialPort library to establish a serial communication channel
// with your Bluetooth printer, allowing you to send print jobs via a specified
// COM port and baud rate.

//i have solved few issues:
//1.if internet disconnected, auto reconnect once internet is back.
//2.if pc inactive too long websocket will close, so added reconnect logic once pc wake up.
//3.all jobs in server side queue will be sent to client once connected for no1. and no2 scenario.
//4.if printer not connected/power off, it will retry 5 times to find the printer.

const WebSocket = require("ws");
const { SerialPort } = require("serialport"); // Explicitly import SerialPort
const path = require("path");
const player = require("play-sound")(); //works with linux best. not sound-play works with window
const { exec } = require("child_process"); // to check internet connection
//const list = SerialPort.list;

let ws; // Declare WebSocket instance globally to manage it properly

// Define printer settings for Bluetooth connection
//const PRINTER_CONFIG = { path: "COM4", baudRate: 9600 }; // Bluetooth printer settings
const PRINTER_CONFIG = { path: "/dev/rfcomm0", baudRate: 9600 }; // linux
const MAX_RETRIES = 5; // Maximum number of retries
const RETRY_DELAY = 5000; // Delay between retries in milliseconds

// Job queue to handle incoming print jobs sequentially
const jobQueue = [];
let isProcessing = false;

// Function to process the next job in the queue
function processNextJob() {
  if (jobQueue.length === 0) {
    isProcessing = false;
    // ✅ ADD THIS LINE
    console.log("Queue empty now.");
    return;
  }

  isProcessing = true;
  // ✅ ADD THIS LINE
  console.log(`Processing job... ${jobQueue.length - 1} remaining after this`);
  
  const { printData, jobId } = jobQueue.shift();

  //The callback (() => { processNextJob(); }) is passed as the fourth argument to openPrinterWithRetry().
  openPrinterWithRetry(printData, jobId, 0, () => {
    processNextJob(); // Process the next job after the current one is done
  });
}

// function ensurePortAvailable(callback) {
//   setTimeout(() => {
//     list().then((ports) => {
//       const portAvailable = ports.some((port) => port.path === PRINTER_CONFIG.path);
//       if (portAvailable) {
//         //console.log('ports------------>', ports)
//         console.log(`Port ${PRINTER_CONFIG.path} is available`);
//         setTimeout(() => {
//           callback(); // Proceed to the next job after a 1-second delay
//         }, 4000); // Delay to ensure the port is ready
//       } else {
//         console.error(`Port ${PRINTER_CONFIG.path} is not yet available. Retrying...`);
//         ensurePortAvailable(callback); // Retry until the port is available
//       }
//     }).catch((err) => {
//       console.error("Error listing ports:", err);
//       callback(); // Proceed to the next job even if listing fails
//     });
//   }, 1000); // Check every 1 second
// }

// callback passed as the 4th arg to openPrinterWithRetry invoked in 3places:
//1.maximum number of retries is reached,printer can't connect.
//2.After printer sends the print job and closes the connection.
//3.error with the serial port

// Function to open the printer with retry logic

function openPrinterWithRetry(printData, jobId, retries = 0, callback) {
  const printer = new SerialPort({
    path: PRINTER_CONFIG.path,
    baudRate: PRINTER_CONFIG.baudRate,
    autoOpen: false, // Prevent auto-opening the port
  });

  printer.open((err) => {
    if (err) {
      console.error(
        `[Attempt ${retries + 1}] Error opening serial port: ${err.message}`
      );
      console.log(
        `[Attempt ${
          retries + 1
        }] Bluetooth printer not available. Will keep trying...`
      );

      setTimeout(() => {
        jobQueue.push({ printData, jobId });
        // ✅ ADD THIS LINE
        console.log(`🔄 Job re-queued. Queue: ${jobQueue.length} job(s) total`);
        callback();
      }, RETRY_DELAY);
      return;
    }

    console.log(`Connected to printer via ${PRINTER_CONFIG.path}`);

    printer.write(Buffer.from(printData), (err) => {
      if (err) {
        console.error(
          `[Attempt ${retries + 1}] Error sending data to printer:`,
          err.message
        );
        console.log(
          `[Attempt ${retries + 1}] Bluetooth write error. Will keep trying...`
        );

        setTimeout(() => {
          jobQueue.push({ printData, jobId });
          // ✅ ADD THIS LINE
          console.log(`🔄 Job re-queued. Queue: ${jobQueue.length} job(s) total`);
          callback();
        }, RETRY_DELAY);
        return;
      } else {
        console.log("Print job sent successfully");

        // Send acknowledgment to the server
        // server will remove the job from the queue after receiving the ack.
        ws.send(JSON.stringify({ type: "ack", jobId }));
        console.log("Acknowledgment sent to the server");
      }

      // Close the connection after sending
      printer.close((closeErr) => {
        if (closeErr) {
          console.error("Error closing the port:", closeErr);
        } else {
          console.log("Port closed successfully");
        }
        setTimeout(() => {
          callback(); // Move to the next job after a 5-second delay to let pc system port close properly
        }, 5000);
      });
    });
  });

  printer.on("error", (err) => {
    console.error(
      `[Attempt ${retries + 1}] Error with the serial port:`,
      err.message
    );
    console.log(
      `[Attempt ${
        retries + 1
      }] Bluetooth serial port error. Will keep trying...`
    );

    setTimeout(() => {
      jobQueue.push({ printData, jobId });
      // ✅ ADD THIS LINE
      console.log(`🔄 Job re-queued. Queue: ${jobQueue.length} job(s) total`);
      callback();
    }, RETRY_DELAY);
  });
}

function reconnectWebSocket() {
  const reconnectInterval = setInterval(() => {
    console.log("Attempting to reconnect to WebSocket...");

    //const newWs = new WebSocket("http://159.223.53.124:3000/print");
    const newWs = new WebSocket("wss://lazyqprint.duckdns.org/print");
    //const newWs = new WebSocket("http://localhost:3000/print");

    newWs.on("open", () => {
      console.log("Reconnected to WebSocket server.");
      clearInterval(reconnectInterval);

      // Reinitialize the WebSocket connection logic
      connectWebSocket();

      // Close the temporary WebSocket instance else will have same port open.
      newWs.close();
    });

    newWs.on("error", (err) => {
      console.error("Reconnection attempt failed:", err.message);
    });
  }, 5000); // Try reconnecting every 5 seconds
}

// Add this function after reconnectWebSocket()
function handleConnectionError() {
  if (ws) {
    ws.close();
    ws = null;
  }
  console.log("Forcing reconnection due to detected connection issue...");
  reconnectWebSocket();
}

// Add this function after handleConnectionError()
function checkInternetConnection() {
  return new Promise((resolve) => {
    // Use ping command suitable for Linux/Raspberry Pi
    exec("ping -c 1 -W 5 8.8.8.8", (error, stdout, stderr) => {
      if (error) {
        resolve(false); // No internet
      } else {
        resolve(true); // Internet available
      }
    });
  });
}

function connectWebSocket() {
  if (ws) {
    ws.close();
    ws = null;
  }

  ws = new WebSocket("wss://lazyqprint.duckdns.org/print");

  // When the WebSocket connection is established
  ws.on("open", () => {
    console.log("Connected to the WebSocket server");
    console.log("Waiting for print jobs ...");

    player.play("online.mp3", function (err) {
      if (err) console.error("Error playing sound:", err);
    });

    setTimeout(() => {
      ws.send(JSON.stringify({ type: "reconnected" }));
      console.log(
        "Reconnection message sent to the server after 5 seconds. server will send all the pending jobs to client."
      );
    }, 5000);
  });

  // When a message is received from the server
  ws.on("message", (data) => {
    console.log("Received a print job:", data);

    player.play("coin.mp3", function (err) {
      if (err) console.error("Error playing sound:", err);
    });

    let job;
    try {
      job = JSON.parse(data);
    } catch (err) {
      console.error("Error parsing job data:", err);
      return;
    }

    const { jobId, data: printData } = job;

    jobQueue.push({ printData, jobId });
    
    // ✅ ADD THIS LINE
    console.log(`New job added. Queue: ${jobQueue.length} job(s) waiting`);
    
    if (!isProcessing) {
      processNextJob();
    }
  });

  // Enhanced WebSocket error handling
  ws.on("error", (error) => {
    const currentTime = new Date().toLocaleTimeString();
    console.error(`[${currentTime}] WebSocket error:`, error.message);

    // Play alert sound immediately when error is detected
    player.play("alert.mp3", function (err) {
      if (err) console.error("Error playing sound:", err);
    });
  });

  // Enhanced close event handling with error codes
  ws.on("close", (code, reason) => {
    const currentTime = new Date().toLocaleTimeString();
    console.log(
      `[${currentTime}] WebSocket closed. Code: ${code}, Reason: ${
        reason || "No reason provided"
      }`
    );

    // Different handling based on close codes
    if (code === 1006) {
      console.log("Connection lost unexpectedly (likely network issue)");
    } else if (code === 1000) {
      console.log("Normal closure");
    } else {
      console.log("Abnormal closure detected");
    }

    // Play alert sound
    player.play("alert.mp3", function (err) {
      if (err) console.error("Error playing sound:", err);
    });

    // Cleanup and reconnect
    if (ws) {
      ws = null;
    }
    reconnectWebSocket();
  });

  // Enhanced ping with active internet checking and error detection
  setInterval(async () => {
    const currentTime = new Date().toLocaleTimeString();

    // First check if we have internet connection
    const hasInternet = await checkInternetConnection();

    if (!hasInternet) {
      console.log(`[${currentTime}] ❌ No internet connection detected!`);
      player.play("alert.mp3", function (err) {
        if (err) console.error("Error playing sound:", err);
      });

      // Close WebSocket if it exists and internet is down
      if (ws && ws.readyState === WebSocket.OPEN) {
        console.log(`[${currentTime}] Closing WebSocket due to no internet`);
        ws.close();
        ws = null;
      }
      return;
    }

    // If we have internet, check WebSocket
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "ping" }));
        console.log(`[${currentTime}] ✅ WebSocket ping sent successfully`);
      } catch (error) {
        console.error(`[${currentTime}] ❌ Error sending ping:`, error.message);
        console.log(
          "Connection appears to be broken. Attempting reconnection..."
        );
        handleConnectionError();
      }
    } else {
      console.log(
        `[${currentTime}] ❌ WebSocket not open (State: ${
          ws ? ws.readyState : "null"
        }). Attempting reconnection...`
      );

      player.play("alert.mp3", function (err) {
        if (err) console.error("Error playing sound:", err);
      });

      // If we have internet but no WebSocket, try to reconnect
      if (!ws || ws.readyState === WebSocket.CLOSED) {
        handleConnectionError();
      }
    }
  }, 10000); // Check every 10 seconds for responsive detection
}

connectWebSocket();
