export const handler = async (event) => {
  console.log(`Amazon EventBridge Scheduler triggered at: ${event.time}`);
};
