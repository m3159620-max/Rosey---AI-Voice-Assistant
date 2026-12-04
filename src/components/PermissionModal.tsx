import React from 'react';
import { motion } from 'motion/react';
import { MicOff } from 'lucide-react';

interface Props {
  assistantName?: string;
  onClose: () => void;
  onUseTextChat?: () => void;
}

export default function PermissionModal({ assistantName, onClose, onUseTextChat }: Props) {
  const companionName = assistantName?.trim() || "Aaru";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-4"
      onClick={onClose}
    >
      <motion.div 
        initial={{ opacity: 0, scale: 0.95, y: 20 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-[#111524] border border-white/15 rounded-3xl p-7 sm:p-8 shadow-2xl flex flex-col items-center text-center relative overflow-hidden"
      >
        <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-red-500 to-orange-500" />
        
        <div className="w-16 h-16 rounded-full bg-red-500/20 flex items-center justify-center mb-5 border border-red-500/30">
          <MicOff size={30} className="text-red-400" />
        </div>
        
        <h2 className="text-xl sm:text-2xl font-bold text-white mb-2.5">Microphone Blocked</h2>
        <p className="text-white/70 text-sm mb-5 leading-relaxed">
          Your browser blocked microphone access for this site, so {companionName} can&apos;t hear your voice yet.
        </p>
        
        <div className="bg-white/5 border border-white/10 rounded-xl p-4 text-left w-full mb-6">
          <p className="text-sm text-white/85 font-semibold mb-2">How to allow microphone:</p>
          <ol className="text-xs text-white/65 list-decimal pl-4 space-y-2 leading-relaxed">
            <li>Click the <strong>lock or settings icon</strong> next to the browser address bar.</li>
            <li>Set <strong>Microphone</strong> to <strong>Allow</strong>.</li>
            <li>Reload the page, or open the app directly in a full browser tab if embedded.</li>
          </ol>
        </div>
        
        <div className="flex flex-col w-full gap-2.5">
          <button 
            onClick={() => window.location.reload()}
            className="w-full py-3 px-4 bg-white text-black font-semibold rounded-xl hover:bg-gray-200 transition-colors cursor-pointer"
          >
            I&apos;ve allowed it, Refresh Page
          </button>
          {onUseTextChat && (
            <button
              onClick={() => {
                onClose();
                onUseTextChat();
              }}
              className="w-full py-2.5 px-4 bg-white/10 text-white font-medium rounded-xl hover:bg-white/15 border border-white/10 transition-colors cursor-pointer"
            >
              Use Text Chat Instead
            </button>
          )}
          <button 
            onClick={onClose}
            className="w-full py-2.5 px-4 bg-white/5 text-white/70 font-medium rounded-xl hover:bg-white/10 transition-colors cursor-pointer"
          >
            Close
          </button>
        </div>
      </motion.div>
    </div>
  );
}
