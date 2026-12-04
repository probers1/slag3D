import React, { useState, useEffect, useRef } from 'react';
import { Heart, User as UserIcon, Shield, Lock, LogOut, Upload, Tag, Menu, X } from 'lucide-react';
import { User } from '../types';

interface NavbarProps {
  user: User | null;
  activeTab: 'all' | 'mine' | 'favorites' | 'collections' | 'tags';
  onTabChange: (tab: 'all' | 'mine' | 'favorites' | 'collections' | 'tags') => void;
  onOpenUpload: () => void;
  onOpenAdmin: () => void;
  onOpenPasswordModal: () => void;
  onLogout: () => void;
  onOpenLogin: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  user,
  activeTab,
  onTabChange,
  onOpenUpload,
  onOpenAdmin,
  onOpenPasswordModal,
  onLogout,
  onOpenLogin,
}) => {
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [isMenuOpen, setIsMenuOpen] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const wordmarkRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const requiredWidthRef = useRef<number>(user ? 960 : 680);

  useEffect(() => {
    if (user) {
      requiredWidthRef.current = Math.max(requiredWidthRef.current, 960);
    } else {
      requiredWidthRef.current = Math.max(requiredWidthRef.current, 680);
    }
  }, [user]);

  useEffect(() => {
    const checkOverflow = () => {
      if (!containerRef.current) return;
      const containerWidth = containerRef.current.clientWidth;

      if (!isOverflowing && wordmarkRef.current && toolbarRef.current) {
        const wordmarkWidth = wordmarkRef.current.offsetWidth;
        const toolbarWidth = toolbarRef.current.scrollWidth;
        const totalNeeded = wordmarkWidth + toolbarWidth + 64;
        if (totalNeeded > 0) {
          requiredWidthRef.current = totalNeeded;
        }
      }

      if (containerWidth < requiredWidthRef.current) {
        setIsOverflowing(true);
      } else {
        setIsOverflowing(false);
        setIsMenuOpen(false);
      }
    };

    checkOverflow();

    const observer = new ResizeObserver(() => {
      checkOverflow();
    });

    if (containerRef.current) {
      observer.observe(containerRef.current);
    }

    window.addEventListener('resize', checkOverflow);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', checkOverflow);
    };
  }, [isOverflowing, user, activeTab]);

  const handleTabClick = (tab: 'all' | 'mine' | 'favorites' | 'collections' | 'tags') => {
    onTabChange(tab);
    setIsMenuOpen(false);
  };

  return (
    <header className="sticky top-0 z-40 bg-[#16161a]/95 backdrop-blur-md border-b border-[#262630] px-4 lg:px-8 py-3.5">
      <div ref={containerRef} className="max-w-[1920px] w-full mx-auto flex items-center justify-between gap-6">
        {/* Zone 1: Brand Wordmark */}
        <div ref={wordmarkRef} className="flex items-center gap-3 shrink-0">
          <button
            onClick={() => handleTabClick('all')}
            className="flex items-center gap-2.5 text-left group focus:outline-none"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-600/20 border border-blue-500/40 flex items-center justify-center text-blue-400 group-hover:bg-blue-600/30 group-hover:border-blue-400 transition-all overflow-hidden">
              <img src="/favicon.png" alt="SLAG3D" className="w-5 h-5" />
            </div>
            <div>
              <span className="text-xl font-bold tracking-tight text-white font-['Plus_Jakarta_Sans',sans-serif]">
                SLAG<span className="text-blue-500">3D</span>
              </span>
              <span className="hidden sm:inline-block ml-2 text-[10px] tracking-wider uppercase text-neutral-400 font-mono">
                Asset Vault
              </span>
            </div>
          </button>
        </div>

        {/* Dynamic Toolbar display: Inline when space permits, Hamburger when overflowing */}
        {!isOverflowing ? (
          <div ref={toolbarRef} className="flex items-center gap-6 shrink-0">
            {/* Navigation Links */}
            <nav className="flex items-center gap-1.5 p-1 bg-[#1c1c23] border border-[#2d2d38] rounded-xl text-sm font-medium">
              <button
                onClick={() => handleTabClick('all')}
                className={`px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'all'
                    ? 'bg-blue-600 text-white shadow-sm font-semibold'
                    : 'text-neutral-400 hover:text-white hover:bg-white/5'
                }`}
              >
                All Models
              </button>
              {user && (
                <>
                  <button
                    onClick={() => handleTabClick('mine')}
                    className={`px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 ${
                      activeTab === 'mine'
                        ? 'bg-blue-600 text-white shadow-sm font-semibold'
                        : 'text-neutral-400 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    My Models
                  </button>
                  <button
                    onClick={() => handleTabClick('favorites')}
                    className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 ${
                      activeTab === 'favorites'
                        ? 'bg-blue-600 text-white shadow-sm font-semibold'
                        : 'text-neutral-400 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <Heart className="w-3.5 h-3.5 fill-current" />
                    Favorites
                  </button>
                </>
              )}
              <button
                onClick={() => handleTabClick('tags')}
                className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 ${
                  activeTab === 'tags'
                    ? 'bg-blue-600 text-white shadow-sm font-semibold'
                    : 'text-neutral-400 hover:text-white hover:bg-white/5'
                }`}
              >
                <Tag className="w-3.5 h-3.5" />
                Tags
              </button>
            </nav>

            {/* Actions & Account Controls */}
            <div className="flex items-center gap-2.5 shrink-0">
              {user ? (
                <>
                  <button
                    onClick={onOpenUpload}
                    className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-500 shadow-md shadow-blue-600/20 active:scale-98 transition-all whitespace-nowrap shrink-0"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Upload Model
                  </button>

                  {user.role === 'admin' && (
                    <button
                      onClick={onOpenAdmin}
                      title="Admin Console"
                      className="p-2 text-neutral-400 hover:text-amber-400 hover:bg-[#23232c] border border-transparent hover:border-amber-500/30 rounded-lg transition-all"
                    >
                      <Shield className="w-4 h-4" />
                    </button>
                  )}

                  <button
                    onClick={onOpenPasswordModal}
                    title="Change Password"
                    className="p-2 text-neutral-400 hover:text-white hover:bg-[#23232c] border border-transparent hover:border-[#333340] rounded-lg transition-all"
                  >
                    <Lock className="w-4 h-4" />
                  </button>

                  <div className="flex items-center gap-2 pl-2 pr-3 py-1 bg-[#1f1f27] border border-[#2f2f3d] rounded-lg text-xs">
                    <div className="w-5 h-5 rounded-full bg-blue-600/30 text-blue-400 flex items-center justify-center font-bold text-[10px]">
                      {user.username.charAt(0).toUpperCase()}
                    </div>
                    <span className="font-medium text-white max-w-[90px] truncate">{user.username}</span>
                    <span className="text-[10px] px-1.5 py-0.2 bg-blue-900/60 text-blue-300 rounded font-mono">
                      {user.role}
                    </span>
                  </div>

                  <button
                    onClick={onLogout}
                    title="Log out"
                    className="p-2 text-neutral-400 hover:text-red-400 hover:bg-red-500/10 border border-transparent hover:border-red-500/20 rounded-lg transition-all"
                  >
                    <LogOut className="w-4 h-4" />
                  </button>
                </>
              ) : (
                <button
                  onClick={onOpenLogin}
                  className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-500 transition-all whitespace-nowrap shrink-0"
                >
                  <UserIcon className="w-3.5 h-3.5" />
                  Sign In
                </button>
              )}
            </div>
          </div>
        ) : (
          /* Hamburger Menu Toggle Button */
          <button
            onClick={() => setIsMenuOpen(!isMenuOpen)}
            aria-label="Toggle Navigation Menu"
            className="p-2 text-neutral-300 hover:text-white hover:bg-[#23232c] border border-[#2e2e3a] rounded-lg transition-colors focus:outline-none"
          >
            {isMenuOpen ? <X className="w-6 h-6 text-blue-400" /> : <Menu className="w-6 h-6" />}
          </button>
        )}
      </div>

      {/* Expanded Hamburger Dropdown Menu when overflowing & opened */}
      {isOverflowing && isMenuOpen && (
        <div className="mt-3 pt-3 border-t border-[#262630] max-w-[1920px] w-full mx-auto flex flex-col gap-3 text-sm font-medium">
          {/* Navigation Links */}
          <div className="flex flex-col gap-1 bg-[#1a1a20] border border-[#2d2d38] p-2 rounded-xl">
            <button
              onClick={() => handleTabClick('all')}
              className={`flex items-center gap-2.5 px-3.5 py-2 rounded-lg text-left transition-all ${
                activeTab === 'all'
                  ? 'bg-blue-600 text-white font-semibold'
                  : 'text-neutral-300 hover:text-white hover:bg-white/5'
              }`}
            >
              All Models
            </button>
            {user && (
              <>
                <button
                  onClick={() => handleTabClick('mine')}
                  className={`flex items-center gap-2.5 px-3.5 py-2 rounded-lg text-left transition-all ${
                    activeTab === 'mine'
                      ? 'bg-blue-600 text-white font-semibold'
                      : 'text-neutral-300 hover:text-white hover:bg-white/5'
                  }`}
                >
                  My Models
                </button>
                <button
                  onClick={() => handleTabClick('favorites')}
                  className={`flex items-center gap-2.5 px-3.5 py-2 rounded-lg text-left transition-all ${
                    activeTab === 'favorites'
                      ? 'bg-blue-600 text-white font-semibold'
                      : 'text-neutral-300 hover:text-white hover:bg-white/5'
                  }`}
                >
                  <Heart className="w-4 h-4 fill-current" />
                  Favorites
                </button>
              </>
            )}
            <button
              onClick={() => handleTabClick('tags')}
              className={`flex items-center gap-2.5 px-3.5 py-2 rounded-lg text-left transition-all ${
                activeTab === 'tags'
                  ? 'bg-blue-600 text-white font-semibold'
                  : 'text-neutral-300 hover:text-white hover:bg-white/5'
              }`}
            >
              <Tag className="w-4 h-4" />
              Tags
            </button>
          </div>

          {/* User Account & Actions */}
          {user ? (
            <div className="flex flex-col gap-2 bg-[#1a1a20] border border-[#2d2d38] p-3 rounded-xl">
              <div className="flex items-center justify-between pb-2 border-b border-[#282834]">
                <div className="flex items-center gap-2">
                  <div className="w-6 h-6 rounded-full bg-blue-600/30 text-blue-400 flex items-center justify-center font-bold text-xs">
                    {user.username.charAt(0).toUpperCase()}
                  </div>
                  <span className="font-semibold text-white">{user.username}</span>
                </div>
                <span className="text-[10px] px-2 py-0.5 bg-blue-900/60 text-blue-300 rounded font-mono uppercase">
                  {user.role}
                </span>
              </div>

              <button
                onClick={() => {
                  onOpenUpload();
                  setIsMenuOpen(false);
                }}
                className="flex items-center justify-center gap-2 w-full py-2 px-3 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-500 rounded-lg transition-colors mt-1"
              >
                <Upload className="w-4 h-4" />
                Upload Model
              </button>

              <div className="flex flex-col gap-1 pt-1">
                {user.role === 'admin' && (
                  <button
                    onClick={() => {
                      onOpenAdmin();
                      setIsMenuOpen(false);
                    }}
                    className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-neutral-300 hover:text-amber-400 hover:bg-[#23232c] rounded-lg transition-colors text-left"
                  >
                    <Shield className="w-4 h-4 text-amber-400" />
                    Admin Console
                  </button>
                )}

                <button
                  onClick={() => {
                    onOpenPasswordModal();
                    setIsMenuOpen(false);
                  }}
                  className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-neutral-300 hover:text-white hover:bg-[#23232c] rounded-lg transition-colors text-left"
                >
                  <Lock className="w-4 h-4 text-neutral-400" />
                  Change Password
                </button>

                <button
                  onClick={() => {
                    onLogout();
                    setIsMenuOpen(false);
                  }}
                  className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-red-400 hover:bg-red-500/10 rounded-lg transition-colors text-left"
                >
                  <LogOut className="w-4 h-4" />
                  Log Out
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => {
                onOpenLogin();
                setIsMenuOpen(false);
              }}
              className="flex items-center justify-center gap-2 w-full py-2.5 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-500 rounded-xl transition-colors"
            >
              <UserIcon className="w-4 h-4" />
              Sign In
            </button>
          )}
        </div>
      )}
    </header>
  );
};