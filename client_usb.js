//i have solved few issues:
//1.if internet disconnected, auto reconnect once internet is back.
//2.if pc inactive too long websocket will close, so added reconnect logic once pc wake up.
//3.all jobs in server side queue will be sent to client once connected for no1. and no2 scenario.
//4.if printer not connected/power off, it will retry infinity times to find the printer.

const WebSocket = require("ws");
const escpos = require("escpos"); // npm i escpos
escpos.USB = require("escpos-usb");
const path = require("path");
const player = require("play-sound")(); //works with linux best. not sound-play works with window
const { exec } = require("child_process"); // to check internet connection(linux)

let ws; // Declare WebSocket instance globally to manage it properly

// Job queue to handle incoming print jobs sequentially
const jobQueue = [];
let isProcessing = false;

//const MAX_RETRIES = 5; // Maximum number of retries
const RETRY_DELAY = 5000; // Delay between retries in milliseconds

// Function to process the next job in the queue
function processNextJob() {
  if (jobQueue.length === 0) {
    isProcessing = false;
    console.log("Job queue empty.");
    return;
  }

  isProcessing = true;
  console.log(`Processing job... ${jobQueue.length - 1} remaining after this`);
  const { printData, jobId } = jobQueue.shift(); //shift() removes the first element from an array and returns that removed element.

  // Attempt to print the job with retry logic
  printWithRetry(printData, jobId, 0, () => {
    processNextJob(); // Process the next job after the current one is done
  });
}

// Function to print with retry logic
function printWithRetry(printData, jobId, retries = 0, callback) {
  const devices = escpos.USB.findPrinter();

  // Handle case where no printers are found
  if (devices.length === 0) {
    console.error(
      `[Attempt ${retries + 1}] No USB printers detected. Will keep trying...`
    );

    // Instead of giving up, put job back in queue and try next job
    setTimeout(() => {
      // Re-queue this job at the END of the queue
      jobQueue.push({
        printData,
        jobId,
      });
      console.log(`Job re-queued. Queue: ${jobQueue.length} job(s) total`);
      callback(); // Move to next job immediately
    }, RETRY_DELAY);
    return;
  }

  // Select the first detected printer
  const device = new escpos.USB(
    devices[0].deviceDescriptor.idVendor,
    devices[0].deviceDescriptor.idProduct
  );
  const printer = new escpos.Printer(device);

  // Open the USB device and send the print job
  device.open(() => {
    // Directly send the raw data to the printer
    printer.text(Buffer.from(printData)); // Print the received data
    printer.cut(); // Cut the paper
    printer.close(() => {
      console.log("Print job sent successfully");

      //Send acknowledgment to the server
      //server will remove the job from the queue after receiving the ack.
      //ensures ack is sent only after WebSocket connection fully established.
      ws.send(JSON.stringify({ type: "ack", jobId }));
      console.log("Ack sent to the server to remove job from server queue:");

      ws.on("error", (err) => {
        console.error("WebSocket error while sending acknowledgment:", err);
      });

      callback(); // Move to the next job after printing
    });
  });

  //Printer Found But Can't Communicate, no paper, ,jam, busy, memory full, malfunction, etc
  device.on("error", (err) => {
    console.error(
      `[Attempt ${retries + 1}] USB device error: ${
        err.message
      }. Will keep trying...`
    );

    // Re-queue this job at the END of the queue (same as printer detection)
    setTimeout(() => {
      jobQueue.push({
        printData,
        jobId,
      });
      console.log(`Job re-queued. Queue: ${jobQueue.length} job(s) total`);
      callback(); // Move to next job immediately
    }, RETRY_DELAY);
  });
}

function reconnectWebSocket() {
  const reconnectInterval = setInterval(() => {
    console.log("Attempting to reconnect to WebSocket...");

    //const newWs = new WebSocket("http://157.245.192.130:3000/print");
    const newWs = new WebSocket("wss://lazyqprint.duckdns.org/print");
    //const newWs = new WebSocket("http://localhost:3000/print");

    newWs.on("open", () => {
      console.log("Successfully reconnected to WebSocket server.");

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

function handleConnectionError() {
  if (ws) {
    ws.close();
    ws = null;
  }
  console.log("Forcing reconnection due to detected connection issue...");
  reconnectWebSocket();
}

// tests if your Raspberry Pi has a real internet connection by trying to reach Google's DNS server.
function checkInternetConnection() {
  return new Promise((resolve) => {
    // Use ping command suitable for Raspberry Pi
    //exec() Runs a shell command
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
    // Ensure the old WebSocket is properly closed
    ws.close(); // Close the WebSocket connection
    ws = null; // Clear the reference
  }
  //create here else re-connect won't works cuz the old one is closed due to internet disconnected.
  //for listening to incoming messages and managing the job queue.
  //maintaining a persistent connection with server to receive print jobs & handle reconnections in case of disconnection.

  //ws = new WebSocket("http://157.245.192.130:3000/print");
  ws = new WebSocket("wss://lazyqprint.duckdns.org/print");
  //ws = new WebSocket("http://localhost:3000/print");

  // When the WebSocket connection is established
  ws.on("open", () => {
    console.log("Connected to the WebSocket server, waiting for print jobs...");

    // Play the notification sound (coin.mp3 in the root folder)
    player.play("online.mp3", function (err) {
      if (err) console.error("Error playing sound:", err);
    });

    //Delay 5 seconds before notifying the server that the client has reconnected
    //server get the msg will run sendPendingJobs function to send all the pending jobs to client.
    setTimeout(() => {
      ws.send(JSON.stringify({ type: "reconnected" }));
      console.log(
        "Reconnection msg sent to the server after 5 sec. server'll send all the pending jobs here to process."
      );
    }, 5000);
  });

  // When a message is received from the server
  ws.on("message", (data) => {
    console.log("Received a print job:", data);
    
    // Play the notification sound (coin.mp3 in the root folder)
    player.play("coin.mp3", function (err) {
      if (err) console.error("Error playing sound:", err);
    });

    // Parse the received data to extract the jobId and print data
    let job;
    try {
      job = JSON.parse(data); // WebSocket sends strings, so parse JSON string into a JavaScript object
    } catch (err) {
      console.error("Error parsing job data:", err);
      return;
    }

    const { jobId, data: printData } = job; // Renames the data property to printData

    // Add the job to the queue
    jobQueue.push({ printData, jobId });
    console.log(`New job added. Queue: ${jobQueue.length} job(s) waiting`);
    if (!isProcessing) {
      processNextJob(); // Start processing if not already doing so
    }
  });

  // Handle WebSocket errors: invalid URL,SSL issues, DNS failure, Connection timout, etc
  ws.on("error", (error) => {
    const currentTime = new Date().toLocaleTimeString();
    console.error(`[${currentTime}] WebSocket error:`, error.message);

    // Play alert sound immediately when error is detected
    player.play("alert.mp3", function (err) {
      if (err) console.error("Error playing sound:", err);
    });
  });

  // Handle WebSocket disconnections, internet down, server crash, etc
  //This ALWAYS fires after an error so error code above it not need reconnect logic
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

  //traditionally sent by server, here we are sending it from client to server to workaround the issue of inactivity timeout.
  //else client will be disconnected after 30 seconds of inactivity.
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
        console.log(`[${currentTime}] Closing WebSocket due to no internet connection.`);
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
  }, 10000); // Check every 10 seconds for more responsive detection
}

connectWebSocket();
